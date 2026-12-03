// 교과별(학년별) 교수·학습 및 평가 운영 계획 (= 수행평가 주제/평가기준)
//
// 이 항목은 학교알리미 OpenAPI 정형 데이터에 없고 hwp/hwpx 첨부파일로만 공시된다.
// 하지만 학교별 공시정보 웹의 내부 요청을 그대로 재현하면 **순수 HTTP fetch로**
// 자동 다운로드가 가능하다 (브라우저 자동화 불필요). 흐름:
//
//   1) OpenAPI 학교기본정보 → SHL_IDF_CD (학교고유식별코드)
//   2) POST /ei/pp/Pneipp_b43_s0p.do  → 첨부파일 목록 + 다운로드 파라미터 (EUC-KR HTML)
//   3) GET  /servlets/EiFileDownLoad.do?...&FILE_SEQ=n → hwp/hwpx
//   4) kordoc parse → 마크다운 + 수행평가 섹션 추출

import { parse } from "kordoc";
import iconv from "iconv-lite";
import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { School } from "./client.js";
import { fetchWithRetry } from "./lib/fetch-with-retry.js";
import { SimpleCache } from "./lib/cache.js";

const BASE = "https://www.schoolinfo.go.kr";
export const DISCLOSURE_PORTAL = `${BASE}/ei/ss/pneiss_a03_s0.do`;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

/** 외부 요청 타임아웃 (ms) — 학교알리미 지연 시 무한 대기 방지 */
const FETCH_TIMEOUT = 20_000;
/** 다운로드/파싱 허용 최대 크기 (50MB) — 메모리/DoS 방어 */
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
/** 'all'(전체 과목) 일괄 조회 상한 — 과목 수십 개 학교의 다운로드 폭주/응답 비대화 방지 */
export const MAX_ALL_DOCS = 20;
/** 이 길이 미만이면 이미지 PDF 등으로 본문 추출이 사실상 실패한 것으로 간주 */
const MIN_USEFUL_MD = 200;

/**
 * 문서 파싱은 한 번에 하나씩. kordoc 파싱 한 번에 RSS 가 150MB 넘게 늘어(실측 136 → 320MB),
 * 동시에 여러 개가 돌면 원격 서버의 메모리 상한을 넘어 프로세스가 재시작되고 진행 중 요청이 모두 끊긴다.
 */
let parseChain: Promise<unknown> = Promise.resolve();
function oneParseAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const run = parseChain.then(fn, fn);
  parseChain = run.catch(() => {});
  return run;
}

/** 파싱 결과 중 쓰는 부분 */
export interface ParsedDoc {
  success: boolean;
  fileType?: string;
  markdown?: string;
  error?: string;
}

const PARSE_CHILD = fileURLToPath(new URL("./parse-child.js", import.meta.url));
/** 파싱 한 건 시간 상한. 넘으면 자식 프로세스를 내리고 실패로 돌려준다 */
const PARSE_TIMEOUT_MS = 90_000;

/**
 * 첨부 문서 파싱. 빌드본(dist/parse-child.js 가 있을 때)은 자식 프로세스에서 파싱한다.
 * 같은 프로세스에서 큰 PDF 를 파싱하면 1분 넘게 이벤트 루프가 막혀 헬스체크가 hang 으로 판정하고 school 을 SIGKILL 했다
 * (2026-12-03 19:03~19:08 KST 세 번, 재시작 뒤 같은 요청이 재시도로 다시 와 되풀이, 진행 중 요청 43건 502).
 * 자식은 본 프로세스를 막지 않고, 시간 상한을 넘기면 자식만 내린다. 소스 직접 실행(tsx)·시험은 같은 프로세스에서 파싱한다.
 */
export async function parseDoc(buffer: ArrayBuffer, filePath?: string, timeoutMs = PARSE_TIMEOUT_MS): Promise<ParsedDoc> {
  if (!existsSync(PARSE_CHILD)) return parse(buffer, filePath ? { filePath } : undefined);
  return parseInChild(PARSE_CHILD, buffer, filePath, timeoutMs);
}

/** 자식 프로세스 하나에 파싱 한 건을 맡긴다. 자식의 표준 출력은 버린다(stdio MCP 응답과 섞이지 않게) */
export function parseInChild(script: string, buffer: ArrayBuffer, filePath: string | undefined, timeoutMs: number): Promise<ParsedDoc> {
  return new Promise((resolve) => {
    const child = fork(script, [], { execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"] });
    let done = false;
    const finish = (r: ParsedDoc): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolve(r);
    };
    const fail = (error: string): void => finish({ success: false, fileType: "unknown", error });
    const timer = setTimeout(() => fail(`문서 파싱이 ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않음`), timeoutMs);
    child.once("message", (m) => finish(m as ParsedDoc));
    child.once("error", (e) => fail(`문서 파싱 프로세스 오류: ${e.message}`));
    child.once("exit", (code, signal) => fail(`문서 파싱 프로세스가 결과 없이 끝남 (${signal ?? code})`));
    child.send({ data: new Uint8Array(buffer), filePath });
  });
}

/**
 * 첨부파일 파싱 결과 캐시(파일 단위, 6시간). 클라이언트가 끊긴 요청을 다시 보낼 때 같은 파일을 또 받아 파싱하지 않게 한다.
 * 결과가 수백 KB 일 수 있어 공용 캐시(500개)와 따로 작게 둔다. 진행 중인 같은 파일 요청은 그 결과를 같이 기다린다.
 */
const parsedCache = new SimpleCache(40);
const parsing = new Map<string, Promise<EvaluationResult>>();
const PARSED_TTL = 6 * 60 * 60 * 1000;

/** 타임아웃 + 재시도 fetch (학교알리미 평가계획 조회/다운로드용) */
async function fetchT(url: string, init: RequestInit = {}, timeout = FETCH_TIMEOUT): Promise<Response> {
  return fetchWithRetry(url, init, { timeout, label: "학교알리미" });
}

/**
 * 공시항목별 첨부파일 다운로드 명세.
 * 다운로드 메커니즘(POST b페이지 → 첨부목록 → EiFileDownLoad.do → kordoc)은 동일하고
 * **항목 코드/엔드포인트만** 항목마다 다르다 (코드는 학교알리미 공시항목 분류 — 전국·전학교급 공통).
 */
export interface DisclosureItemSpec {
  /** 항목 조회 POST 엔드포인트 (/ei/pp/ 하위). 엔드포인트 번호 = GS_HANGMOK_CD */
  endpoint: string;
  /** 공시항목 고정 코드 (POST body + 다운로드 파라미터 폴백) */
  codes: {
    GS_HANGMOK_CD: string; GS_HANGMOK_NO: string; GS_HANGMOK_NM: string;
    GS_BURYU_CD: string; JG_BURYU_CD: string; JG_HANGMOK_CD: string; JG_GUBUN: string;
  };
  /** 첨부파일 우선순위 점수 (낮을수록 우선) — 한 항목에 파일이 여럿일 때 본문 파일 선별 */
  score: (filename: string) => number;
  /** 변환 마크다운에서 뽑아낼 관심 섹션 키워드 */
  sectionKeywords: string[];
}

const EVAL_SECTION_KEYWORDS = ["수행평가", "평가기준", "평가요소", "평가방법", "평가영역", "반영비율", "평가시기", "성취기준", "지필", "정기시험"];
const CURRICULUM_SECTION_KEYWORDS = ["편제", "이수단위", "이수 단위", "단위 배당", "학점 배당", "시간 배당", "교과(군)", "창의적 체험활동", "학년군", "기준 단위"];

/** 4-가. 교과별(학년별) 교수·학습 및 평가 운영 계획 (= 수행평가 주제·평가기준) */
export const EVAL_ITEM_SPEC: DisclosureItemSpec = {
  endpoint: "Pneipp_b43_s0p.do",
  codes: {
    GS_HANGMOK_CD: "43", GS_HANGMOK_NO: "4-가",
    GS_HANGMOK_NM: "교과별(학년별) 교수ㆍ학습 및 평가계획에 관한 사항",
    GS_BURYU_CD: "JG110", JG_BURYU_CD: "JG040", JG_HANGMOK_CD: "14", JG_GUBUN: "1",
  },
  score: evalScore,
  sectionKeywords: EVAL_SECTION_KEYWORDS,
};

/** 2-가. 학교교육과정 편성·운영 및 평가에 관한 사항 (= 교육과정 편제표) */
export const CURRICULUM_ITEM_SPEC: DisclosureItemSpec = {
  endpoint: "Pneipp_b14_s0p.do",
  codes: {
    GS_HANGMOK_CD: "14", GS_HANGMOK_NO: "2-가",
    GS_HANGMOK_NM: "학교교육과정 편성ㆍ운영 및 평가에 관한 사항",
    GS_BURYU_CD: "JG100", JG_BURYU_CD: "JG020", JG_HANGMOK_CD: "05", JG_GUBUN: "1",
  },
  score: curriculumScore,
  sectionKeywords: CURRICULUM_SECTION_KEYWORDS,
};

export interface EvaluationFile {
  seq: string; // FILE_SEQ
  filename: string;
  sizeKB?: number;
}

/**
 * 학교알리미 "자료제출일" 드롭다운(#select_trans_dt)의 한 항목 — 실제 제출 회차.
 * value="{JG_YEAR}{JG_CHASU}" 형태(예: "20253" = 2025년 3차)를 그대로 분해한 것.
 * 관찰상 1차=4월(1학기), 3차=9월(2학기) 패턴이나, 학교/연도별 예외 가능성을 감안해
 * "그 해 최소 chasu=1학기, 최대 chasu=2학기"로 일반화해 판단한다 (하드코딩 1/3 지양).
 */
export interface SubmissionRound {
  year: number;
  chasu: number;
  label: string; // 예: "(3차) 2025년 09월"
  selected: boolean;
}

/** #select_trans_dt 드롭다운에서 제출 회차 목록을 파싱한다 */
function parseSubmissionRounds(html: string): SubmissionRound[] {
  const sel = html.match(/<select[^>]*id="select_trans_dt"[^>]*>([\s\S]*?)<\/select>/i);
  if (!sel) return [];
  const rounds: SubmissionRound[] = [];
  const re = /<option\s+value="(\d{4})(\d+)"\s*(selected)?\s*>\s*([^<]*)<\/option>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sel[1]))) {
    rounds.push({ year: Number(m[1]), chasu: Number(m[2]), label: m[4].trim(), selected: !!m[3] });
  }
  return rounds;
}

/** 평가계획 첨부파일 목록 + 다운로드 파라미터 조회 (POST b43) */
export async function fetchEvaluationFiles(
  shlIdfCd: string,
  schoolName: string,
  year = new Date().getFullYear(),
  spec: DisclosureItemSpec = EVAL_ITEM_SPEC,
  chasu?: number
): Promise<{ files: EvaluationFile[]; downloadParams: Record<string, string>; rounds: SubmissionRound[] }> {
  if (!shlIdfCd) throw new Error("학교고유식별코드(SHL_IDF_CD)가 없습니다.");
  const body = new URLSearchParams({
    ...spec.codes,
    HG_NM: schoolName,
    SHL_IDF_CD: shlIdfCd,
    GS_TYPE: "Y",
    JG_YEAR: String(year),
    SORT: "BR",
    CHOSEN_JG_YEAR: String(year),
    PRE_JG_YEAR: String(year),
    LOAD_TYPE: "single",
  });
  // 회차(학기) 미지정 시 서버가 최신 제출분을 기본으로 준다 — 특정 학기가 필요하면 명시해야 함.
  if (chasu != null) body.set("JG_CHASU", String(chasu));

  const res = await fetchT(`${BASE}/ei/pp/${spec.endpoint}`, {
    method: "POST",
    headers: {
      "User-Agent": UA,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: `${BASE}/ei/ss/Pneiss_b01_s0.do`,
    },
    body,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} — 평가계획 항목 조회 실패`);
  const listBuf = Buffer.from(await res.arrayBuffer());
  if (listBuf.byteLength > MAX_DOWNLOAD_BYTES) throw new Error("평가계획 목록 응답이 너무 큽니다.");
  const html = iconv.decode(listBuf, "euc-kr");

  // 첨부파일 목록: getEiFile43('N') + 파일명.확장자(NN KB)
  const files = parseFileList(html);
  // 다운로드 폼 파라미터 (eiFileDownForm hidden)
  const downloadParams = parseDownloadParams(html, shlIdfCd, year, spec);
  // 자료제출일(회차) 드롭다운 — 몇 차까지 제출됐는지, 어느 회차가 1/2학기인지 판단용
  const rounds = parseSubmissionRounds(html);
  // 실제 반영된 회차값으로 다운로드 파라미터 보정 (요청한 chasu가 있으면 그걸로 확정)
  if (chasu != null) downloadParams.JG_CHASU = String(chasu);

  return { files, downloadParams, rounds };
}

function parseFileList(html: string): EvaluationFile[] {
  const files: EvaluationFile[] = [];
  const seen = new Set<string>();
  // <a ... onclick="getEiFile43('5')...">파일명.hwpx(89 KB)</a>
  // 파일명에 괄호가 있을 수 있으므로 앵커(>)와 종료(<) 사이 전체를 잡고, 크기 표기는 선택적.
  // 핸들러명은 항목마다 다르다(4-가=getEiFile43, 2-가=getEiFile14)므로 getEiFile\d*로 일반화.
  // onclick 따옴표(작은/큰), 인자 공백·따옴표 유무를 모두 허용 (HTML 변형 견고화).
  const re =
    /onclick=["'][^"']*getEiFile\d*\(\s*['"]?(\d+)['"]?\s*\)[^"']*["'][^>]*>\s*([^<]*?\.(?:hwpx|hwp|pdf|docx|xlsx))\s*(?:\(\s*([\d.,]+)\s*([KM]B)\s*\))?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    files.push({ seq: m[1], filename: m[2].trim(), sizeKB: toKB(m[3], m[4]) });
  }
  // 폴백: 순서 기반 매칭 (onclick과 파일명이 분리된 비표준 구조)
  if (files.length === 0) {
    const seqs = [...html.matchAll(/getEiFile\d*\(\s*['"]?(\d+)['"]?\s*\)/g)].map((x) => x[1]);
    const names = [...html.matchAll(/([^>\s][^<>]*?\.(?:hwpx|hwp|pdf|docx|xlsx))\s*(?:\(\s*([\d.,]+)\s*([KM]B)\s*\))?/gi)];
    // 개수가 일치할 때만 신뢰 (어긋나면 seq↔파일명 뒤바뀜 위험)
    if (seqs.length === names.length) {
      seqs.forEach((seq, i) => {
        files.push({ seq, filename: names[i][1].trim(), sizeKB: toKB(names[i][2], names[i][3]) });
      });
    } else {
      // 최후 폴백: 파일명 없이 seq만 (다운로드 후 Content-Disposition으로 파일명 확보)
      seqs.forEach((seq) => { if (!seen.has(seq)) { seen.add(seq); files.push({ seq, filename: `첨부파일_${seq}` }); } });
    }
  }
  return files;
}

/** "89", "1,234"(KB) / "1.2"(MB) → KB 숫자 */
function toKB(num?: string, unit?: string): number | undefined {
  if (!num) return undefined;
  const n = parseFloat(num.replace(/,/g, ""));
  if (!isFinite(n)) return undefined;
  return /MB/i.test(unit ?? "") ? Math.round(n * 1024) : n;
}

function parseDownloadParams(
  html: string,
  shlIdfCd: string,
  year: number,
  spec: DisclosureItemSpec
): Record<string, string> {
  const params: Record<string, string> = {};
  const formIdx = html.indexOf("eiFileDownForm");
  // 폼 전체를 </form>까지 잡는다 (고정 1200B 슬라이스는 hidden이 많으면 뒤쪽 필수값을 잘랐음).
  let seg = html;
  if (formIdx >= 0) {
    const end = html.indexOf("</form>", formIdx);
    seg = html.slice(formIdx, end >= 0 ? end : formIdx + 4096);
  }
  const re = /name="([A-Za-z_][A-Za-z0-9_]*)"[^>]*?value="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(seg))) {
    // 값은 코드/연도 등 단순 토큰만 신뢰 (외부 HTML에서 추출 → 방어적 형식 검증)
    if (!(m[1] in params) && /^[\w.\-]*$/.test(m[2])) params[m[1]] = m[2];
  }
  // 필수값 보강
  params.SHL_IDF_CD ??= shlIdfCd;
  params.JG_BURYU_CD ??= spec.codes.JG_BURYU_CD;
  params.JG_HANGMOK_CD ??= spec.codes.JG_HANGMOK_CD;
  params.JG_GUBUN ??= spec.codes.JG_GUBUN;
  params.JG_YEAR ??= String(year);
  params.JG_CHASU ??= "1";
  params.PRE_JG_YEAR ??= String(year);
  return params;
}

/** 특정 첨부파일 다운로드 (GET EiFileDownLoad) */
export async function downloadEvaluationFile(
  downloadParams: Record<string, string>,
  seq: string,
  spec: DisclosureItemSpec = EVAL_ITEM_SPEC
): Promise<{ buffer: ArrayBuffer; filename: string }> {
  if (!/^\d+$/.test(seq)) throw new Error("잘못된 파일 식별자입니다.");
  const qs = new URLSearchParams({ ...downloadParams, FILE_SEQ: seq });
  const res = await fetchT(`${BASE}/servlets/EiFileDownLoad.do?${qs}`, {
    headers: { "User-Agent": UA, Referer: `${BASE}/ei/pp/${spec.endpoint}` },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} — 파일 다운로드 실패`);
  // 크기 상한 — Content-Length 선검사 + 실제 바이트 재확인
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_DOWNLOAD_BYTES) throw new Error("파일이 너무 큽니다 (50MB 초과).");
  const buffer = await res.arrayBuffer();
  if (buffer.byteLength > MAX_DOWNLOAD_BYTES) throw new Error("파일이 너무 큽니다 (50MB 초과).");
  // Content-Disposition에서 파일명 (RFC URL-encoded)
  let filename = `evaluation_${seq}`;
  const cd = res.headers.get("content-disposition") ?? "";
  const fm = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i);
  if (fm) {
    try {
      filename = decodeURIComponent(fm[1].trim());
    } catch {
      filename = fm[1].trim();
    }
  }
  return { buffer, filename };
}

export interface EvaluationResult {
  filename: string;
  fileType: string;
  markdown: string;
  evaluationSections: string[];
  /** 본문 추출이 빈약(이미지 PDF 추정)해 OCR/수동확인이 필요할 때 true */
  needsOcr?: boolean;
}

/**
 * 같은 해에 제출된 회차들 중 학기를 판단한다.
 * 관찰된 패턴(1차=4월=1학기, 3차=9월=2학기)을 하드코딩하지 않고,
 * 그 해의 최소 chasu를 1학기, 최대 chasu를 2학기로 취급한다 — 회차 번호 자체가
 * 학교/연도마다 다를 수 있어(정정 회차 등) 상대적 순서로 판단하는 편이 안전하다.
 */
function roundForSemester(rounds: SubmissionRound[], year: number, semester: 1 | 2): SubmissionRound | undefined {
  const ofYear = rounds.filter((r) => r.year === year).sort((a, b) => a.chasu - b.chasu);
  if (!ofYear.length) return undefined;
  if (semester === 1) return ofYear[0];
  // 2학기: 그 해에 회차가 2개 이상 있어야 함(1개뿐이면 아직 2학기 자료가 없다는 뜻)
  return ofYear.length > 1 ? ofYear[ofYear.length - 1] : undefined;
}

/**
 * 평가계획 첨부파일 목록을 수행평가 관련성 순으로 정렬해 반환한다 (다운로드/파싱 전).
 * 과목별로 쪼개진 학교(과목별 PDF 여러 개)는 목록을 먼저 보여주고 선택하게 하기 위함.
 *
 * @param semester 1(1학기) | 2(2학기) 지정 시, 그 학기에 해당하는 제출 회차를 찾아 재조회한다.
 *   해당 학기 자료가 아직 없으면(예: 연중 2학기 미제출) 명시적으로 에러를 던진다 — 엉뚱한
 *   학기 자료를 조용히 대신 반환하지 않는다.
 */
export async function listEvaluationDocs(
  school: School,
  year?: number,
  spec: DisclosureItemSpec = EVAL_ITEM_SPEC,
  semester?: 1 | 2
): Promise<{ docs: EvaluationFile[]; downloadParams: Record<string, string>; year: number; chasu?: number; rounds: SubmissionRound[] }> {
  // 연도 미지정 시: 올해 → (연초엔 신학년도 평가계획이 아직 미공시이므로) 작년 순으로 자동 폴백.
  // 사용자가 연도를 명시하면 그 해만 조회 (임의 폴백 금지).
  const thisYear = new Date().getFullYear();
  const candidates = year != null ? [year] : [thisYear, thisYear - 1];
  for (const y of candidates) {
    let { files, downloadParams, rounds } = await fetchEvaluationFiles(school.shlIdfCd, school.name, y, spec);
    if (!files.length) continue;

    let chasu: number | undefined;
    if (semester != null) {
      const target = roundForSemester(rounds, y, semester);
      if (!target) {
        // 연도 폴백 없이(임의 학기 대체 금지) 다음 연도 후보로 넘어가되, 마지막까지 못 찾으면 아래에서 에러.
        if (y === candidates[candidates.length - 1]) {
          const available = rounds.filter((r) => r.year === y).map((r) => r.label).join(", ") || "없음";
          throw new Error(
            `${y}년 ${semester}학기 평가계획 자료가 아직 제출되지 않았습니다. (${y}년 제출 회차: ${available})`
          );
        }
        continue;
      }
      chasu = target.chasu;
      // 이미 그 회차가 기본으로 로드돼 있으면 재요청 생략
      if (!target.selected) {
        ({ files, downloadParams, rounds } = await fetchEvaluationFiles(school.shlIdfCd, school.name, y, spec, chasu));
      }
    }

    const docs = files
      .filter((f) => /\.(hwpx|hwp|pdf|docx)$/i.test(f.filename))
      .sort((a, b) => spec.score(a.filename) - spec.score(b.filename));
    return { docs: docs.length ? docs : files, downloadParams, year: y, chasu, rounds };
  }
  throw new Error(
    `${candidates.join("·")}년도 평가계획 첨부파일을 찾지 못했습니다. (다른 연도를 지정하거나 ${DISCLOSURE_PORTAL} 직접 확인)`
  );
}

/** 특정 첨부파일을 다운로드 + kordoc 파싱 */
export async function fetchEvaluationBySeq(
  downloadParams: Record<string, string>,
  file: EvaluationFile,
  spec: DisclosureItemSpec = EVAL_ITEM_SPEC
): Promise<EvaluationResult> {
  const key = `${spec.endpoint}?${new URLSearchParams({ ...downloadParams, FILE_SEQ: file.seq })}`;
  const hit = parsedCache.get<EvaluationResult>(key);
  if (hit) return hit;
  const pending = parsing.get(key);
  if (pending) return pending;
  const job = (async () => {
    const { buffer, filename } = await downloadEvaluationFile(downloadParams, file.seq, spec);
    // filePath를 넘기지 않는다: 다운로드 파일명은 디스크에 없는 가짜 경로라
    // kordoc의 배포용 HWP COM 폴백이 존재하지 않는 파일을 열려 시도할 수 있음.
    // 포맷은 매직바이트로 자동 감지되므로 ArrayBuffer만으로 충분.
    const parsed = await oneParseAtATime(() => parseDoc(buffer));
    const markdown = parsed.success ? parsed.markdown ?? "" : "";
    const result: EvaluationResult = {
      filename: filename || file.filename,
      fileType: parsed.fileType ?? "unknown",
      markdown,
      evaluationSections: extractEvaluationSections(markdown, spec.sectionKeywords),
    };
    parsedCache.set(key, result, PARSED_TTL);
    return result;
  })();
  parsing.set(key, job);
  try {
    return await job;
  } finally {
    parsing.delete(key);
  }
}

/**
 * 학교의 평가계획을 **자동으로** 다운로드하고 kordoc으로 파싱한다.
 * - 기본: 우선순위 1순위 파일 1개
 * - opts.all: 전체 과목 파일
 * - opts.seq: 특정 파일만 (과목 선택)
 * - opts.semester: 1(1학기)|2(2학기) — 해당 학기 제출 회차로 재조회
 */
export async function autoFetchEvaluation(
  school: School,
  year?: number,
  opts: { all?: boolean; seq?: string; semester?: 1 | 2 } = {},
  spec: DisclosureItemSpec = EVAL_ITEM_SPEC
): Promise<EvaluationResult[]> {
  const { docs, downloadParams } = await listEvaluationDocs(school, year, spec, opts.semester);

  if (opts.seq) {
    const f = docs.find((d) => d.seq === opts.seq);
    return f ? [await fetchEvaluationBySeq(downloadParams, f, spec)] : [];
  }
  if (opts.all) {
    const results: EvaluationResult[] = [];
    for (const f of docs.slice(0, MAX_ALL_DOCS)) results.push(await fetchEvaluationBySeq(downloadParams, f, spec));
    if (docs.length > MAX_ALL_DOCS) {
      results.push({
        filename: `(이하 ${docs.length - MAX_ALL_DOCS}개 파일 생략)`,
        fileType: "info",
        markdown: `> 평가계획 파일이 ${docs.length}개로 많아 앞쪽 ${MAX_ALL_DOCS}개만 표시했습니다. 특정 과목은 과목명으로 지정해 조회하세요.`,
        evaluationSections: [],
      });
    }
    return results;
  }
  // 기본: 우선순위대로 시도하되, 이미지 PDF 등으로 내용이 빈약하면 다음 파일로 폴백
  let best: EvaluationResult | null = null;
  for (const f of docs.slice(0, 6)) {
    const r = await fetchEvaluationBySeq(downloadParams, f, spec);
    if (r.markdown.trim().length >= MIN_USEFUL_MD) return [r];
    if (!best) best = r;
  }
  // 모든 후보가 빈약 → 이미지 PDF 추정. 호출부가 수동 안내를 노출하도록 플래그를 싣는다.
  if (best && best.markdown.trim().length < MIN_USEFUL_MD) best.needsOcr = true;
  return best ? [best] : [];
}

/** 파일명 기반 수행평가 관련성 점수 (낮을수록 우선) */
function evalScore(filename: string): number {
  if (/교수.?학습|평가\s*계획|평가\s*운영/.test(filename)) return 0;
  if (/학업성적관리/.test(filename)) return 2;
  return 1;
}

/**
 * 파일명에서 학년을 추출한다 (예: "...3학년 전과목...hwp" → 3).
 * 1~3학년 통합본처럼 학년 표기가 없는 파일(단일 첨부, 전학년 합본)은 null —
 * 이 경우 학년으로 거를 대상이 없다는 뜻이므로 그대로 통과시켜야 한다.
 */
export function gradeInFilename(filename: string): number | null {
  // "2026학년도" 의 끝자리를 학년으로 오독하지 않아야 한다. 한국 학교 문서는 파일명에
  // 거의 항상 학년도가 들어가서, 이걸 막지 않으면 **모든 파일이 학년 표기를 가진 것으로
  // 잡히고 값도 틀린다** (실측: "2026학년도 한문과…" → 6, "2025학년도 3학년…" → 5).
  //   (?<![0-9])  앞이 숫자면 연도의 일부 → 제외
  //   (?!도)      "학년도" 는 학년이 아님
  const m = filename.match(/(?<![0-9])([1-6])\s*학년(?!도)/);
  return m ? Number(m[1]) : null;
}

/**
 * 파일명 기반 교육과정 편제표 관련성 점수 (낮을수록 우선).
 * 2-가 항목엔 '편제표 본문'과 '연간학사일정'이 함께 올라오는 경우가 많아,
 * 학사일정류를 후순위로 밀고 교육과정/교육계획 문서를 우선 선택한다.
 * 공백 변형("교육 계획" vs "교육계획서")을 흡수하려 공백을 제거하고 매칭.
 */
function curriculumScore(filename: string): number {
  const n = filename.replace(/\s/g, "");
  if (/연간학사일정|학사일정/.test(n)) return 3; // 학사 캘린더 — 편제표 아님
  if (/(학교)?교육과정|교육계획/.test(n)) return 0; // 편제표 본문
  return 1;
}

/** 평가계획 찾는 법 안내 (자동 다운로드 실패 시 폴백) */
export function evaluationGuide(school: School, year = new Date().getFullYear()): string {
  return [
    `📋 "${school.name}"의 교수·학습 및 평가 운영 계획(수행평가) 수동 확인`,
    ``,
    `1. 학교별 공시정보: ${DISCLOSURE_PORTAL}`,
    `2. "${school.name}" 검색 → 연도 ${year}`,
    `3. "학업성취사항" → "교과별(학년별) 교수·학습 및 평가계획"`,
    `4. 학년별 .hwp 다운로드`,
    `   학교 홈페이지: ${school.homepage || "(미등록)"}`,
  ].join("\n");
}

/** 내려받은(혹은 업로드된) 평가계획 문서를 kordoc으로 파싱 */
export async function parseEvaluationDocument(
  input: ArrayBuffer | Buffer,
  filePath?: string
): Promise<{ fileType: string; markdown: string; evaluationSections: string[] }> {
  const buf = input instanceof ArrayBuffer ? input : toArrayBuffer(input);
  const result = await oneParseAtATime(() => parseDoc(buf, filePath));
  if (!result.success) throw new Error("문서 파싱 실패");
  const markdown = result.markdown ?? "";
  return {
    fileType: result.fileType ?? "unknown",
    markdown,
    evaluationSections: extractEvaluationSections(markdown),
  };
}

/** 마크다운에서 수행평가/평가 관련 구간 추출 */
export function extractEvaluationSections(markdown: string, keywords: string[] = EVAL_SECTION_KEYWORDS): string[] {
  const blocks = markdown.split(/\n\s*\n/);
  const hits: string[] = [];
  for (const block of blocks) {
    if (keywords.some((k) => block.includes(k))) hits.push(block.trim());
  }
  return hits;
}

// ─── 학년별 종합 평가표 구조화 (통합 1파일 학교용) ───────────────────────────
//
// 통합형 학교(전학년·전과목 한 파일)는 변환 마크다운이 수백 KB·표 수백 개라
// 통째로 렌더하면 모바일이 죽는다. kordoc 변환물엔 #헤딩이 없고 <table>로만 구성되므로,
// "학년 종합표"(한 학년 전과목 요약표)를 찾아 학년 라벨·교과를 뽑아낸다.
// 웹앱은 이 구조로 학년/과목 단위만 선택 렌더 → 거대 DOM 일괄 생성을 피한다.

// 교과명 (긴 이름 우선 매칭: "기술ㆍ가정"이 "기술"보다 먼저 잡혀야 함)
const SUBJECTS = [
  "과학탐구실험", "기술ㆍ가정", "진로와 직업", "제2외국어", "통합사회", "통합과학",
  "국어", "도덕", "사회", "역사", "수학", "과학", "기술", "가정", "정보",
  "체육", "음악", "미술", "영어", "한문", "일본어", "중국어", "진로", "보건", "환경",
].sort((a, b) => b.length - a.length);

export interface GradeOverview {
  grade: number | null; // 1~6 (매핑 실패 시 null)
  label: string;        // 화면 라벨 (예: "1학년")
  subjects: string[];   // 이 종합표에서 추출된 교과 (등장 순서)
  tableHtml: string;    // 종합표 HTML (각 교과 행에 data-subject 주입됨)
  details?: Record<string, string>; // 교과명 → 상세 평가표(성취기준 포함) HTML
}

/** 성취기준 코드 약자 → 교과 (캡션이 과목을 안 줄 때 보조 판별) */
const CRITERIA_ABBR: Record<string, string> = {
  국: "국어", 도: "도덕", 사: "사회", 역: "역사", 수: "수학", 과: "과학",
  영: "영어", 체: "체육", 음: "음악", 미: "미술", 정: "정보", 한: "한문", 한문: "한문",
  기가: "기술ㆍ가정", 가정: "기술ㆍ가정", 기술: "기술ㆍ가정", 일: "일본어", 중: "중국어",
};

/** 헤더에 '성취기준' 컬럼이 있는 과목별 상세 평가표인지 */
function isSubjectDetailTable(tableHtml: string): boolean {
  const firstRow = (tableHtml.match(/<tr[^>]*>([\s\S]*?)<\/tr>/i) || [])[1] || "";
  return /성취\s*기준/.test(plainText(firstRow));
}

/** 텍스트에서 교과명 탐지 — 단어 경계 기반(부분일치 오탐 방지) */
function subjectInText(text: string): string | null {
  for (const s of SUBJECTS) {
    const pat = s.replace(/[·ㆍ]/g, "[·ㆍ]").replace(/\s+/g, "\\s*");
    // 앞: 시작/비한글, 뒤: 끝/(과)?/비한글. 단 합성 구분자(·ㆍ)는 경계로 인정하지 않아
    // '사회·문화'→'사회', '과학사'→'과학' 같은 부분일치 오탐을 차단한다.
    const re = new RegExp(`(?:^|[^가-힣])${pat}(?:과)?(?:$|[^가-힣ㆍ·])`);
    if (re.test(text)) return s;
  }
  return null;
}

/** 성취기준 코드([9국05-01]) 약자 최빈값으로 교과 추정 */
function subjectByCode(tableHtml: string): string | null {
  // 성취기준 코드 학교급 prefix를 모두 인식: 초[4/6]·중[9]·고[10/12]
  const codes = [...tableHtml.matchAll(/\[\d{1,2}\s*([가-힣]{1,3})\d/g)].map((m) => m[1]);
  const freq: Record<string, number> = {};
  for (const c of codes) {
    const s = CRITERIA_ABBR[c];
    if (s) freq[s] = (freq[s] || 0) + 1;
  }
  const top = Object.entries(freq).sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : null;
}

/**
 * 과목별 상세 평가표(성취기준 포함)를 학년/과목에 매핑해 grades[].details에 담는다.
 * 통합 문서는 "N학년 과목 N학기" 캡션을 선언하고 이후 표가 그에 귀속되는 구조라
 * 순차 상태(현재 학년/과목)를 유지하되, 표 내용의 성취기준 코드로 과목을 보정한다.
 * 오매핑 방지: 종합표에서 이미 확인된 학년·과목 조합에만 붙인다.
 */
function attachSubjectDetails(markdown: string, grades: GradeOverview[]): void {
  const byGrade = new Map<number, GradeOverview>();
  for (const g of grades) if (g.grade != null) byGrade.set(g.grade, g);
  if (!byGrade.size) return;
  let curGrade: number | null = null;
  let curSubject: string | null = null;
  let lastIdx = 0;
  for (const { html, index } of topLevelTables(markdown)) {
    const between = plainText(markdown.slice(lastIdx, index));
    lastIdx = index + html.length;
    // 본문 각주('2학년 때 이수' 등)의 'N학년' 오인 방지: 종합표로 구조화된 학년만 채택
    const gm = [...between.matchAll(/([1-6])\s*학년/g)];
    for (let i = gm.length - 1; i >= 0; i--) {
      const g = Number(gm[i][1]);
      if (byGrade.has(g)) { curGrade = g; break; }
    }
    // 캡션은 '운영 계획' 뒤 전체에서 탐지 (좁은 윈도우는 캡션이 표보다 멀 때 놓침)
    const capPart = between.split(/운영\s*계획/).pop() || between;
    const subj = subjectInText(capPart);
    if (subj) curSubject = subj;
    if (!isSubjectDetailTable(html)) continue;
    const useSubj = subjectByCode(html) || curSubject;
    if (curGrade == null || !useSubj) continue;
    const g = byGrade.get(curGrade);
    if (!g || !g.subjects.includes(useSubj)) continue;
    (g.details ??= {})[useSubj] = (g.details[useSubj] || "") + html;
  }
}

export interface StructuredEvaluation {
  grades: GradeOverview[];
  allSubjects: string[];
}

function plainText(s: string): string {
  return s.replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/gi, " ").replace(/\s+/g, " ").trim();
}

/** 셀 텍스트가 교과명이면 정규 교과명 반환 (공백·중점 변형 흡수) */
function matchSubject(cell: string): string | null {
  const c = cell.replace(/\s/g, "").replace(/·/g, "ㆍ");
  for (const s of SUBJECTS) {
    const k = s.replace(/\s/g, "").replace(/·/g, "ㆍ");
    if (c === k || c === k + "과") return s;
  }
  return null;
}

/** 중첩을 고려해 최상위 <table>…</table> 블록만 추출 (위치 포함) */
function topLevelTables(md: string): { html: string; index: number }[] {
  const out: { html: string; index: number }[] = [];
  const re = /<\/?table[^>]*>/gi;
  let depth = 0, start = -1, m: RegExpExecArray | null;
  while ((m = re.exec(md))) {
    if (m[0][1] !== "/") {
      if (depth === 0) start = m.index;
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        out.push({ html: md.slice(start, m.index + m[0].length), index: start });
        start = -1;
      }
    }
  }
  return out;
}

/**
 * 표의 데이터 행 rowspan을 펼쳐(셀 복제) 각 행을 독립적으로 만든다.
 * 통합형 종합표는 "학기" 등 공통 셀을 rowspan으로 한 행에만 두는데, 과목 칩 필터가
 * 그 행을 display:none 하면 나머지 행의 컬럼이 한 칸씩 밀려 헤더와 어긋난다.
 * rowspan을 펼치면 어느 행을 숨겨도 정렬이 유지된다. (헤더 th 행은 원본 유지)
 */
function expandRowspanCells(tableHtml: string): string {
  interface Cell {
    tag: string;
    attrs: string;
    html: string;
    colspan: number;
    rowspan: number;
  }
  // 셀 안 중첩 <table>이 있으면 non-greedy 정규식이 안쪽 </tr>/</td>에서 조기 매칭해
  // 바깥 셀이 잘리고 마크업이 깨진다 → 변형 없이 원본 유지 (정렬 위험보다 무손상 우선)
  if ((tableHtml.match(/<table/gi) || []).length > 1) return tableHtml;

  const trRe = /<tr(\s[^>]*)?>([\s\S]*?)<\/tr>/gi;
  const cellRe = /<(t[dh])([^>]*)>([\s\S]*?)<\/t[dh]>/gi;
  const numAttr = (s: string, name: string): number => {
    const m = new RegExp(name + '=["\']?(\\d+)', "i").exec(s);
    return m ? Math.max(1, parseInt(m[1], 10)) : 1;
  };
  const rawRows = [...tableHtml.matchAll(trRe)];
  if (!rawRows.length) return tableHtml;
  const rows = rawRows.map((r) => {
    const cells: Cell[] = [...r[2].matchAll(cellRe)].map((c) => ({
      tag: c[1], attrs: c[2] || "", html: c[3],
      colspan: numAttr(c[2] || "", "colspan"), rowspan: numAttr(c[2] || "", "rowspan"),
    }));
    const isHeader = cells.length > 0 && cells.every((c) => c.tag.toLowerCase() === "th");
    return { attr: r[1] || "", cells, isHeader };
  });
  const dataStart = rows.findIndex((r) => !r.isHeader);
  if (dataStart < 0) return tableHtml; // 데이터 행이 없으면 펼칠 것 없음

  const stripRs = (a: string) => a.replace(/\s*rowspan=["']?\d+["']?/i, "");
  const setRs = (a: string, n: number) =>
    /rowspan=/i.test(a) ? a.replace(/rowspan=["']?\d+["']?/i, `rowspan="${n}"`) : `${a} rowspan="${n}"`;
  const tag = (c: Cell, attrs: string) => `<${c.tag}${attrs}>${c.html}</${c.tag}>`;

  // pending[col] = 위 행에서 내려오는 rowspan 셀 (시작 컬럼에만 보관)
  const pending: ({ cell: Cell; left: number } | null)[] = [];
  const outTrs: string[] = [];

  for (let ri = 0; ri < rows.length; ri++) {
    const { attr, cells, isHeader } = rows[ri];
    const out: string[] = [];
    let col = 0, ci = 0, guard = 0;
    while (guard++ < 3000) {
      const p = pending[col];
      if (p && p.left > 0) {
        // 위에서 내려온 셀: 데이터 행이면 복제(정렬 유지), 헤더 행이면 병합 유지(출력 생략)
        if (!isHeader) out.push(tag(p.cell, stripRs(p.cell.attrs)));
        p.left--;
        col += p.cell.colspan;
        continue;
      }
      if (ci < cells.length) {
        const c = cells[ci++];
        if (isHeader) {
          const endRow = ri + c.rowspan - 1;
          if (c.rowspan > 1 && endRow >= dataStart) {
            // 헤더 셀이 데이터 행까지 걸침 → 헤더 출력은 헤더 영역까지로 클램프, 초과분은 데이터에 복제
            const headerRows = dataStart - ri;
            out.push(tag(c, headerRows > 1 ? setRs(c.attrs, headerRows) : stripRs(c.attrs)));
            pending[col] = { cell: c, left: endRow - (dataStart - 1) };
          } else {
            // 헤더 내부 rowspan(다른 헤더 행 덮음) 또는 단일 행 → 원본 유지, 헤더 영역에서 소비
            out.push(tag(c, c.attrs));
            pending[col] = c.rowspan > 1 ? { cell: c, left: c.rowspan - 1 } : null;
          }
        } else {
          out.push(tag(c, stripRs(c.attrs)));
          pending[col] = c.rowspan > 1 ? { cell: c, left: c.rowspan - 1 } : null;
        }
        col += c.colspan;
        continue;
      }
      // 원본 셀 소진 — 뒤쪽 컬럼에 활성 rowspan이 남았으면 그 컬럼으로 점프
      let next = -1;
      for (let cc = col; cc < pending.length; cc++) {
        const pc = pending[cc];
        if (pc && pc.left > 0) { next = cc; break; }
      }
      if (next < 0) break;
      col = next;
    }
    outTrs.push(`<tr${attr}>${out.join("")}</tr>`);
  }

  const first = tableHtml.search(/<tr[\s>]/i);
  const last = tableHtml.toLowerCase().lastIndexOf("</tr>");
  if (first < 0 || last < 0) return tableHtml;
  return tableHtml.slice(0, first) + outTrs.join("") + tableHtml.slice(last + 5);
}

/** 종합표의 각 교과 행에 data-subject 속성을 주입하고 교과 순서를 수집 */
function annotateSubjectRows(tableHtml: string): { html: string; subjects: string[] } {
  const subjects: string[] = [];
  const seen = new Set<string>();
  const html = tableHtml.replace(/<tr(\s[^>]*)?>([\s\S]*?)<\/tr>/gi, (full, attr, inner) => {
    const cells = [...inner.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => plainText(c[1]));
    let subj: string | null = null;
    for (const c of cells) {
      const hit = matchSubject(c);
      if (hit) { subj = hit; break; }
    }
    if (!subj) return full;
    if (!seen.has(subj)) { seen.add(subj); subjects.push(subj); }
    return `<tr data-subject="${subj}"${attr || ""}>${inner}</tr>`;
  });
  return { html, subjects };
}

/** 종합표 직전 텍스트에서 학년 라벨 추론 */
function gradeBefore(md: string, index: number): { grade: number | null; label: string } {
  const before = plainText(md.slice(Math.max(0, index - 400), index));
  // "N학년 (교과별) 평가/운영 계획" 형태 캡션 우선 (가장 표에 가까운 매칭)
  const cap = [...before.matchAll(/([1-6])\s*학년[^0-9]{0,10}(?:평가|운영)/g)];
  if (cap.length) {
    const g = Number(cap[cap.length - 1][1]);
    return { grade: g, label: `${g}학년` };
  }
  return { grade: null, label: "" };
}

/** 평가표 내용을 담은 표인지 (편제·시수표 등 비평가표 제외) */
function looksLikeEvalTable(tableHtml: string): boolean {
  // 자유학기제 1학년처럼 "과정 중심 평가 내용"만 있는 표도 평가표로 인정.
  // 편제·시수표엔 이런 평가 어휘가 없어 자연히 걸러진다.
  return /수행평가|반영\s*비율|정기시험|평가\s*요소|평가\s*방법|평가\s*영역|평가\s*기준|평가\s*내용|과정\s*중심\s*평가/.test(
    tableHtml
  );
}

/**
 * GFM 파이프표(| a | b |)를 HTML <table>로 변환한다 (PDF 마크다운 정규화용).
 * 표 외 텍스트(학년 캡션 등)는 그대로 둬 gradeBefore의 위치 추론이 유지된다.
 * GFM 표엔 rowspan/colspan이 없어 expandRowspanCells는 자연히 no-op이 된다.
 */
function gfmTablesToHtml(md: string): string {
  const lines = md.split("\n");
  const isRow = (s: string) => s.trim().startsWith("|") && s.includes("|", 1);
  // 구분선 행: | --- | :--: | … (대시 필수, 정렬 콜론 허용)
  const isSep = (s: string) => /-/.test(s) && /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-*:?\s*$/.test(s);
  const splitCells = (s: string) => {
    let t = s.trim();
    if (t.startsWith("|")) t = t.slice(1);
    if (t.endsWith("|")) t = t.slice(0, -1);
    return t.split("|").map((c) => c.trim());
  };
  // 셀 텍스트 이스케이프 — XSS 방어(클라 DOMPurify가 최종 게이트지만 서버단도 정제).
  // 단 줄바꿈 토큰 <br>은 hwpx 표와 동일하게 살린다 (평가요소 다중 항목 가독성).
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/&lt;br\s*\/?&gt;/gi, "<br>");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (i + 1 < lines.length && isRow(lines[i]) && isSep(lines[i + 1])) {
      const header = splitCells(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && isRow(lines[i]) && !isSep(lines[i])) {
        rows.push(splitCells(lines[i]));
        i++;
      }
      const th = `<tr>${header.map((c) => `<th>${esc(c)}</th>`).join("")}</tr>`;
      const trs = rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("");
      out.push(`<table>${th}${trs}</table>`);
      continue;
    }
    out.push(lines[i]);
    i++;
  }
  return out.join("\n");
}

/**
 * 통합형 평가계획 마크다운을 학년별 종합표로 구조화한다.
 * 학년이 매핑된 종합표가 1개 이상일 때만 결과를 반환(아니면 null → 호출부가 폴백 렌더).
 */
export function structureEvaluation(markdown: string): StructuredEvaluation | null {
  // 과대 문서(이상치)는 동기 정규식 스캔이 이벤트 루프를 길게 점유(CPU DoS)하므로 구조화하지 않고
  // 폴백(slim doc/원본 다운로드)으로 보낸다. 정상 통합문서는 수백KB라 2MB 여유 충분.
  if (markdown.length > 2_000_000) return null;
  // PDF는 표가 GFM 파이프표(| … |)로 나와 이 파이프라인(topLevelTables 등 <table> 전용)이 못 본다.
  // <table>가 없고 GFM 표만 있는 문서(=PDF)면 HTML <table>로 정규화해 hwpx와 동일 경로를 태운다.
  if (!/<table/i.test(markdown) && /^\s*\|.*\|\s*$/m.test(markdown)) {
    markdown = gfmTablesToHtml(markdown);
  }
  const grades: GradeOverview[] = [];
  const subjUnion = new Set<string>();
  for (const { html, index } of topLevelTables(markdown)) {
    if (!looksLikeEvalTable(html)) continue;
    // rowspan(학기 등 공통 셀)을 먼저 펼쳐야 과목 필터로 행을 숨겨도 컬럼이 안 밀린다
    const expanded = expandRowspanCells(html);
    const { html: annotated, subjects } = annotateSubjectRows(expanded);
    if (subjects.length < 5) continue; // 한 학년 전과목 종합표만 (과목별 세부표 제외)
    const { grade, label } = gradeBefore(markdown, index);
    if (grade == null) continue; // 학년 라벨 못 찾으면 구조화 대상 제외
    grades.push({ grade, label, subjects, tableHtml: annotated });
    subjects.forEach((s) => subjUnion.add(s));
  }
  if (!grades.length) return null;
  grades.sort((a, b) => (a.grade ?? 99) - (b.grade ?? 99));
  // 같은 학년이 중복 매핑되면 교과가 더 많은 표 1개만 유지
  const byGrade = new Map<number, GradeOverview>();
  for (const g of grades) {
    const key = g.grade as number;
    const prev = byGrade.get(key);
    if (!prev || g.subjects.length > prev.subjects.length) byGrade.set(key, g);
  }
  const deduped = [...byGrade.values()].sort((a, b) => (a.grade ?? 99) - (b.grade ?? 99));
  // 과목별 상세 평가표(성취기준)를 학년/과목에 매핑해 details에 부착
  attachSubjectDetails(markdown, deduped);
  return { grades: deduped, allSubjects: [...subjUnion] };
}

function toArrayBuffer(b: Buffer): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}
