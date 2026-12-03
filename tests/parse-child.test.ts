// 첨부 문서 파싱 자식 프로세스 배관: 결과 받기·비정상 종료·시간 초과 (2026-12-03 school hang 재시작)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseInChild } from "../src/evaluation.js";

const dir = mkdtempSync(join(tmpdir(), "school-parse-child-"));
const script = (name: string, body: string): string => {
  const p = join(dir, name);
  writeFileSync(p, body);
  return p;
};

test("자식이 보낸 결과를 돌려준다", async () => {
  const echo = script("echo.mjs", `process.once("message", m => { console.log("stdout 은 버린다"); process.send({ success: true, fileType: "pdf", markdown: "bytes=" + m.data.byteLength + " " + m.filePath }, () => process.exit(0)) })`);
  const r = await parseInChild(echo, new Uint8Array([1, 2, 3]).buffer, "a.pdf", 10_000);
  assert.deepEqual(r, { success: true, fileType: "pdf", markdown: "bytes=3 a.pdf" });
});

test("자식이 결과 없이 끝나면 실패", async () => {
  const crash = script("crash.mjs", `process.once("message", () => process.exit(3))`);
  const r = await parseInChild(crash, new ArrayBuffer(4), undefined, 10_000);
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /결과 없이 끝남 \(3\)/);
});

test("시간 상한을 넘기면 자식을 내리고 실패, 본 프로세스는 막히지 않는다", async () => {
  const hang = script("hang.mjs", `process.once("message", () => { const t = Date.now(); while (Date.now() - t < 60000) {} })`);
  let ticks = 0;
  const iv = setInterval(() => ticks++, 20);
  const r = await parseInChild(hang, new ArrayBuffer(4), undefined, 400);
  clearInterval(iv);
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /안에 끝나지 않음/);
  assert.ok(ticks >= 5, `본 프로세스 타이머가 돌아야 한다 (ticks=${ticks})`);
});

test("빌드 설정에 자식 프로세스 스크립트가 들어 있다 (빠지면 parseDoc 이 같은 프로세스 파싱으로 돌아간다)", async () => {
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync(new URL("../tsup.config.ts", import.meta.url), "utf8"), /"src\/parse-child\.ts"/);
});
