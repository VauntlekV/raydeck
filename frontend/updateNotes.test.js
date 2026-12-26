import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_NOTES_CHARS,
  MAX_NOTES_LINES,
  mergeUpdateState,
  resolveReleaseUrl,
  summarizeReleaseNotes,
} from "./src/updateNotes.ts";

test("summarizeReleaseNotes handles empty, short, multiline, and overlong notes", () => {
  assert.deepEqual(summarizeReleaseNotes(""), { text: "", truncated: false });
  assert.deepEqual(summarizeReleaseNotes("   \r\n  "), {
    text: "",
    truncated: false,
  });

  const short = summarizeReleaseNotes("## 变更\r\n- 修复回程探测\r\n\r\n\r\n- 优化更新日志");
  assert.equal(short.truncated, false);
  assert.equal(short.text, "## 变更\n- 修复回程探测\n\n- 优化更新日志");

  const manyLines = Array.from({ length: MAX_NOTES_LINES + 4 }, (_, i) => `- item ${i + 1}`).join("\n");
  const lineCut = summarizeReleaseNotes(manyLines);
  assert.equal(lineCut.truncated, true);
  assert.equal(lineCut.text.split("\n").length, MAX_NOTES_LINES);
  assert.equal(lineCut.text.endsWith("…"), true);

  const longText = "更新内容".repeat(200);
  const charCut = summarizeReleaseNotes(longText);
  assert.equal(charCut.truncated, true);
  assert.ok(Array.from(charCut.text).length <= MAX_NOTES_CHARS + 1);
  assert.equal(charCut.text.endsWith("…"), true);

  const backendTruncated = summarizeReleaseNotes("后端已截断内容…");
  assert.equal(backendTruncated.truncated, true);
  assert.equal(backendTruncated.text, "后端已截断内容…");
});

test("resolveReleaseUrl validates github release links and falls back safely", () => {
  assert.equal(
    resolveReleaseUrl(
      {
        latest: "v0.4.0",
        releaseUrl: "https://github.com/VauntlekV/raydeck/releases/tag/v0.4.0",
      },
      "VauntlekV/raydeck",
    ),
    "https://github.com/VauntlekV/raydeck/releases/tag/v0.4.0",
  );
  assert.equal(
    resolveReleaseUrl({ latest: "v0.4.0" }, "VauntlekV/raydeck"),
    "https://github.com/VauntlekV/raydeck/releases/tag/v0.4.0",
  );
  assert.equal(
    resolveReleaseUrl(
      { latest: "v0.4.0", releaseUrl: "javascript:alert(1)" },
      "VauntlekV/raydeck",
    ),
    "https://github.com/VauntlekV/raydeck/releases/tag/v0.4.0",
  );
  assert.equal(
    resolveReleaseUrl(
      { latest: "abcdef0123456789abcdef0123456789abcdef01" },
      "VauntlekV/raydeck",
    ),
    "",
  );
});

test("mergeUpdateState preserves release metadata during polling for same latest version", () => {
  const prev = {
    current: "v0.3.0",
    latest: "v0.4.0",
    status: "ready",
    releaseUrl: "https://github.com/VauntlekV/raydeck/releases/tag/v0.4.0",
    releaseNotes: "- 新增特性",
  };
  const polling = mergeUpdateState(prev, {
    current: "v0.3.0",
    latest: "v0.4.0",
    status: "running",
  });
  assert.equal(polling.releaseUrl, prev.releaseUrl);
  assert.equal(polling.releaseNotes, prev.releaseNotes);

  const nextVersion = mergeUpdateState(prev, {
    current: "v0.3.0",
    latest: "v0.5.0",
    status: "ready",
  });
  assert.equal(nextVersion.releaseNotes, undefined);
});
