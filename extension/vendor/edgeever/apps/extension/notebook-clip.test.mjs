import { readFileSync } from "node:fs";
import { expect, test } from "../../../../tests/harness.mjs";
import { clipNotebookId } from "./src/extension.ts";

const targets = [
  { id: "repo_video", repo_id: "repo_video", parent_id: null, name: "Video" },
  { id: "repo_default", repo_id: "repo_default", parent_id: null, name: "Default Repo", is_default: true },
  { id: "repo_default:doc_clips", repo_id: "repo_default", parent_id: "doc_clips", name: "Default Repo / Clips" },
];

test("keeps a saved target (repo or nested doc) that still exists", () => {
  expect(clipNotebookId("repo_video", targets)).toBe("repo_video");
  expect(clipNotebookId("repo_default:doc_clips", targets)).toBe("repo_default:doc_clips");
});

test("uses the default target when the saved id is empty or no longer exists", () => {
  expect(clipNotebookId("", targets)).toBe("repo_default");
  expect(clipNotebookId("   ", targets)).toBe("repo_default");
  expect(clipNotebookId("repo_deleted", targets)).toBe("repo_default");
  expect(clipNotebookId("\u0001\u0005token1", targets)).toBe("repo_default");
  expect(clipNotebookId("", [{ id: "repo_later", name: "Later" }, { id: "repo_inbox", name: "Inbox", is_default: true }])).toBe("repo_inbox");
  expect(clipNotebookId("", [{ id: "repo_first", parent_id: null, name: "First" }])).toBe("repo_first");
});

test("reports no target when the target list is empty", () => {
  expect(clipNotebookId("repo_video", [])).toBe("");
  expect(clipNotebookId("repo_video", [{ id: "  " }])).toBe("");
});

test("tweet and the other direct clips resolve a target the instance still has", () => {
  const background = readFileSync(new URL("./src/background.ts", import.meta.url), "utf8");
  expect(background).not.toContain("notebookId: settings.notebookId");
  for (const marker of [
    "await saveCapturedTweetNote",
    "await saveCapturedImageNote",
    "await saveCapturedXhsNote",
    "await saveCapturedZhihuNote",
    "await saveCapturedRedditPost",
  ]) {
    const call = background.slice(background.indexOf(marker), background.indexOf(marker) + 280);
    expect(call).toContain("notebookForClip(settings)");
  }
});
