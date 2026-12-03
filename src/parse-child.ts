// 첨부 문서 파싱 자식 프로세스 (evaluation.ts 의 parseDoc 이 띄운다).
// 파일 바이트와 옵션을 받아 한 번 파싱하고 결과를 보낸 뒤 끝난다. 파싱에 쓴 메모리는 프로세스와 함께 반납된다.
import { parse } from "kordoc";

process.once("message", async (msg: { data: Uint8Array; filePath?: string }) => {
  let reply: { success: boolean; fileType?: string; markdown?: string; error?: string };
  try {
    const d = msg.data;
    const r = await parse(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer, msg.filePath ? { filePath: msg.filePath } : undefined);
    reply = r.success
      ? { success: true, fileType: r.fileType, markdown: r.markdown }
      : { success: false, fileType: r.fileType, error: r.error };
  } catch (e) {
    reply = { success: false, error: e instanceof Error ? e.message : String(e) };
  }
  process.send!(reply, () => process.exit(0));
});
