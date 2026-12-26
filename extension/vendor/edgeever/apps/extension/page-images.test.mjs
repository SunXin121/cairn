import { readFileSync } from "node:fs";
import { describe, expect, test } from "../../../../tests/harness.mjs";
import { markdownToDoc } from "../../../../tests/markdown-to-doc.mjs";
import {
  embedPageImages,
  MAX_PAGE_IMAGE_TOTAL_BYTES,
  MAX_PAGE_IMAGES,
  pageImageRefs,
  readBodyWithLimit,
  replacePageImageUrls,
} from "./src/page-images.ts";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const created = { rev: 1, updated_at: 1700000000000 };
const pngFile = { bytes: png, mimeType: "image/png" };

const createClient = ({ failUploadFor = [], failSave = false, serverDoc = created, upload } = {}) => {
  const calls = { uploads: [], saves: [] };
  let next = 0;
  return {
    calls,
    client: {
      uploadImage: async (file, signal) => {
        if (upload) return upload(file, signal);
        if (failUploadFor.includes(file.filename)) throw new Error("upload failed");
        calls.uploads.push({ file });
        next += 1;
        return { id: `res_${next}`, url: `/files/res_${next}/${file.filename}` };
      },
      updateDoc: async (docId, body) => {
        if (failSave || body.base_rev !== serverDoc.rev || body.base_updated_at !== serverDoc.updated_at) {
          const conflict = new Error("Document modified in Cairn");
          conflict.status = 409;
          throw conflict;
        }
        calls.saves.push({ docId, body });
        return { doc: { id: docId, rev: serverDoc.rev + 1, updated_at: serverDoc.updated_at + 1 } };
      },
    },
  };
};

const onlyFrom = (urls) => async (image) => (urls.includes(image.url) ? pngFile : null);

describe("page clip images", () => {
  test("source positions distinguish real images from identical escaped text and repeated quoted code", () => {
    const url = "https://cdn.example.com/a.png";
    const escaped = `\\![A](${url})\n\n![A](${url})`;
    expect(replacePageImageUrls(escaped, [{ href: url, url: "/files/real/a.png" }])).toBe(`\\![A](${url})\n\n![A](/files/real/a.png)`);
    const code = `\`\`\`md\n![A](${url})\n\`\`\``;
    const markdown = `${code.split("\n").map((line) => "> " + line).join("\n")}\n\n![A](${url})\n\n${code}`;
    expect(pageImageRefs(markdown, "https://example.com")).toEqual([{ href: url, url }]);
    expect(replacePageImageUrls(markdown, [{ href: url, url: "/files/real/a.png" }])).toBe(
      markdown.replace(`\n\n![A](${url})\n\n`, "\n\n![A](/files/real/a.png)\n\n"),
    );
  });

  test("source positions preserve quoted multiline labels, table images and shared reference definitions", () => {
    const markdown = '> ![quoted\n> label](https://cdn.example.com/a.png)\n\n| Image |\n| --- |\n| ![table][img] |\n\n![other][img]\n\n[img]: https://cdn.example.com/b.png "Title"';
    expect(pageImageRefs(markdown, "https://example.com")).toEqual([
      { href: "https://cdn.example.com/a.png", url: "https://cdn.example.com/a.png" },
      { href: "https://cdn.example.com/b.png", url: "https://cdn.example.com/b.png" },
    ]);
    expect(replacePageImageUrls(markdown, [
      { href: "https://cdn.example.com/a.png", url: "/files/a/a.png" },
      { href: "https://cdn.example.com/b.png", url: "/files/b/b.png" },
    ])).toBe(
      '> ![quoted\n> label](/files/a/a.png)\n\n| Image |\n| --- |\n| ![table](/files/b/b.png "Title") |\n\n![other](/files/b/b.png "Title")\n\n[img]: https://cdn.example.com/b.png "Title"',
    );
  });

  test("parser label boundaries preserve brackets inside alt code spans and inline HTML", () => {
    for (const alt of ["a `[` b", "a `]` b", 'a <span title="]">b</span>']) {
      const markdown = `![${alt}](https://example.com/a.png)`;
      expect(pageImageRefs(markdown, "https://example.com")).toEqual([{ href: "https://example.com/a.png", url: "https://example.com/a.png" }]);
      expect(replacePageImageUrls(markdown, [{ href: "https://example.com/a.png", url: "/files/image/a.png" }])).toBe(`![${alt}](/files/image/a.png)`);
    }
  });

  test("image archival preserves decoded titles without losing image nodes or table columns", async () => {
    const url = "https://cdn.example.com/title.png";
    const sources = [
      `![caption](${url} "A&#10;&#10;B")`,
      `![caption](${url} "A &amp;copy; B")`,
      `![caption](${url} "A&#13;B")`,
      `![caption][ref]\n\n[ref]: ${url} "A &amp;quot; &#10;&#10; B"`,
      `| Image | Next |\n| --- | --- |\n| ![caption](${url} "A&#124;B") | untouched |`,
    ];
    const images = (doc) => {
      const out = [];
      const visit = (node) => {
        if (node.type === "image") out.push(node);
        (node.content || []).forEach(visit);
      };
      visit(doc);
      return out;
    };
    for (const markdown of sources) {
      const before = markdownToDoc(markdown);
      const original = images(before);
      expect(original).toHaveLength(1);
      const { client, calls } = createClient();
      expect(await embedPageImages(client, { docId: "doc_1", markdown, created, images: pageImageRefs(markdown, "https://example.com"), download: async () => pngFile })).toEqual({ embedded: 1, total: 1 });
      const saved = markdownToDoc(calls.saves[0].body.markdown);
      const archived = images(saved);
      expect(archived).toHaveLength(1);
      expect(archived[0].attrs).toEqual({ ...original[0].attrs, src: "/files/res_1/title.png" });
      const table = saved.content.find((node) => node.type === "table");
      if (table) {
        expect(table.content[1].content).toHaveLength(2);
        expect(JSON.stringify(table.content[1].content[1])).toContain("untouched");
      }
    }
  });

  test("counts every external image while transferring only the first 30", async () => {
    const markdown = Array.from({ length: 32 }, (_, index) => `![${index}](https://example.com/${index}.png)`).join("\n\n");
    const images = pageImageRefs(markdown, "https://example.com", Infinity);
    const { client, calls } = createClient();
    const result = await embedPageImages(client, { docId: "doc_1", markdown, created, images, download: async () => pngFile });
    expect(result).toEqual({ embedded: 30, total: 32 });
    expect(calls.uploads).toHaveLength(30);
    expect(calls.saves[0].body.markdown).toContain("![31](https://example.com/31.png)");
  });

  test("finds remote image addresses, resolving relative ones against the page", () => {
    const markdown = [
      "![Hero](https://cdn.example.com/hero.png)",
      '![rel](/img/a.jpg "Caption")',
      "![dup](https://cdn.example.com/hero.png)",
      "![data](data:image/png;base64,AAAA)",
      "![local](/files/res_1/local.png)",
      "[not an image](https://example.com/page)",
      "![](<https://cdn.example.com/with space.png>)",
    ].join("\n\n");

    expect(pageImageRefs(markdown, "https://example.com/post/1")).toEqual([
      { href: "https://cdn.example.com/hero.png", url: "https://cdn.example.com/hero.png" },
      { href: "/img/a.jpg", url: "https://example.com/img/a.jpg" },
      { href: "https://cdn.example.com/with space.png", url: "https://cdn.example.com/with%20space.png" },
    ]);
  });

  test("ignores image syntax inside code blocks and code spans", () => {
    const markdown = [
      "Inline `![span](https://cdn.example.com/span.png)` example.",
      "    ![indented](https://cdn.example.com/indented.png)",
      "```md\n![example](https://cdn.example.com/a.png)\n```",
      "- item\n\n  ```\n  ![in list](https://cdn.example.com/a.png)\n  ```\n- ![real](https://cdn.example.com/a.png)",
    ].join("\n\n");

    expect(pageImageRefs(markdown, "https://example.com")).toEqual([
      { href: "https://cdn.example.com/a.png", url: "https://cdn.example.com/a.png" },
    ]);
    expect(replacePageImageUrls(markdown, [{ href: "https://cdn.example.com/a.png", url: "/files/res_1/a.png" }])).toBe(
      markdown.replace("![real](https://cdn.example.com/a.png)", "![real](/files/res_1/a.png)"),
    );
  });

  test("reads destinations with escaped and nested parentheses", () => {
    const markdown = [
      "![A](https://example.com/a_\\(b\\).png)",
      '![B [x]](https://example.com/p(1).png "Say \\"hi\\"")',
      "> quoted ![C](https://example.com/c.png)",
    ].join("\n\n");

    expect(pageImageRefs(markdown, "https://example.com")).toEqual([
      { href: "https://example.com/a_(b).png", url: "https://example.com/a_(b).png" },
      { href: "https://example.com/p(1).png", url: "https://example.com/p(1).png" },
      { href: "https://example.com/c.png", url: "https://example.com/c.png" },
    ]);
    expect(replacePageImageUrls(markdown, [
      { href: "https://example.com/a_(b).png", url: "/files/res_1/a.png" },
      { href: "https://example.com/p(1).png", url: "/files/res_2/p.png" },
      { href: "https://example.com/c.png", url: "/files/res_3/c.png" },
    ])).toBe([
      "![A](/files/res_1/a.png)",
      '![B [x]](/files/res_2/p.png "Say \\"hi\\"")',
      "> quoted ![C](/files/res_3/c.png)",
    ].join("\n\n"));
  });

  test("caps how many images one clip copies", () => {
    const markdown = Array.from({ length: MAX_PAGE_IMAGES + 5 }, (_, index) => `![](https://cdn.example.com/${index}.png)`).join("\n");
    expect(pageImageRefs(markdown, "https://example.com")).toHaveLength(MAX_PAGE_IMAGES);
  });

  test("rewrites only uploaded images and keeps alt text and titles", () => {
    const markdown = '![Hero](https://cdn.example.com/hero.png "Title")\n\n![Other](https://cdn.example.com/other.png)';
    expect(replacePageImageUrls(markdown, [{ href: "https://cdn.example.com/hero.png", url: "/files/res_9/hero.png" }])).toBe(
      '![Hero](/files/res_9/hero.png "Title")\n\n![Other](https://cdn.example.com/other.png)',
    );
  });

  test("uploads downloaded images and patches the rewritten document once with base_rev and base_updated_at", async () => {
    const markdown = "# Post\n\n![A](https://cdn.example.com/a.png)\n\n![B](https://cdn.example.com/b.png)";
    const { client, calls } = createClient();

    const result = await embedPageImages(client, {
      docId: "doc_1",
      markdown,
      created,
      images: pageImageRefs(markdown, "https://example.com"),
      download: onlyFrom(["https://cdn.example.com/a.png"]),
    });

    expect(result).toEqual({ embedded: 1, total: 2 });
    expect(calls.uploads).toHaveLength(1);
    expect(calls.saves).toEqual([{
      docId: "doc_1",
      body: {
        markdown: "# Post\n\n![A](/files/res_1/a.png)\n\n![B](https://cdn.example.com/b.png)",
        base_updated_at: created.updated_at,
        base_rev: created.rev,
      },
    }]);
  });

  test("does not overwrite a document edited in Cairn while its images were copied (409 conflict)", async () => {
    const markdown = "![A](https://cdn.example.com/a.png)";
    for (const serverDoc of [{ rev: 2, updated_at: created.updated_at }, { rev: 1, updated_at: created.updated_at + 500 }]) {
      const { client, calls } = createClient({ serverDoc });
      const result = await embedPageImages(client, {
        docId: "doc_1",
        markdown,
        created,
        images: pageImageRefs(markdown, "https://example.com"),
        download: onlyFrom(["https://cdn.example.com/a.png"]),
      });
      expect(result).toEqual({ embedded: 0, total: 1 });
      expect(calls.saves).toHaveLength(0);
    }
  });

  test("leaves the saved document untouched when nothing could be copied", async () => {
    const markdown = "![A](https://cdn.example.com/a.png)";
    const { client, calls } = createClient({ failUploadFor: ["a.png"] });

    const result = await embedPageImages(client, {
      docId: "doc_1",
      markdown,
      created,
      images: pageImageRefs(markdown, "https://example.com"),
      download: onlyFrom(["https://cdn.example.com/a.png"]),
    });

    expect(result).toEqual({ embedded: 0, total: 1 });
    expect(calls.saves).toHaveLength(0);
  });

  test("does not throw when PATCH returns 409 conflict", async () => {
    const markdown = "![A](https://cdn.example.com/a.png)";
    const { client } = createClient({ failSave: true });
    const result = await embedPageImages(client, {
      docId: "doc_1",
      markdown,
      created,
      images: pageImageRefs(markdown, "https://example.com"),
      download: onlyFrom(["https://cdn.example.com/a.png"]),
    });
    expect(result).toEqual({ embedded: 0, total: 1 });
  });

  test("holds one image at a time and shrinks the byte limit as images upload", async () => {
    const markdown = Array.from({ length: 5 }, (_, index) => `![](https://cdn.example.com/${index}.png)`).join("\n\n");
    const { client } = createClient();
    const events = [];
    const limits = [];
    const size = 15 * 1024 * 1024;
    const result = await embedPageImages({
      ...client,
      uploadImage: async (file, signal) => {
        events.push(`upload ${file.filename}`);
        return client.uploadImage(file, signal);
      },
    }, {
      docId: "doc_1",
      markdown,
      created,
      images: pageImageRefs(markdown, "https://example.com"),
      download: async (image, { maxBytes }) => {
        events.push(`download ${image.url.split("/").at(-1)}`);
        limits.push(maxBytes);
        const bytes = new Uint8Array(Math.min(size, maxBytes));
        bytes.set(png);
        return { bytes, mimeType: "image/png" };
      },
    });

    expect(events.slice(0, 4)).toEqual(["download 0.png", "upload 0.png", "download 1.png", "upload 1.png"]);
    expect(limits[0]).toBe(20 * 1024 * 1024);
    expect(limits.at(-1)).toBe(MAX_PAGE_IMAGE_TOTAL_BYTES - 3 * size);
    expect(limits).toHaveLength(4);
    expect(result.embedded).toBe(4);
  });

  test("stops waiting on stalled downloads and uploads once the budget is spent", async () => {
    const markdown = "![A](https://cdn.example.com/a.png)\n\n![B](https://cdn.example.com/b.png)\n\n![C](https://cdn.example.com/c.png)";
    const never = new Promise(() => {});
    const signals = [];
    const { client, calls } = createClient({
      upload: (file, signal) => {
        signals.push(signal);
        return file.filename === "b.png" ? never : Promise.resolve({ id: "res_a", url: "/files/res_a/a.png" });
      },
    });

    const startedAt = Date.now();
    const result = await embedPageImages(client, {
      docId: "doc_1",
      markdown,
      created,
      images: pageImageRefs(markdown, "https://example.com"),
      download: async (image, { timeoutMs }) => {
        expect(timeoutMs).toBeLessThanOrEqual(100);
        return image.url.endsWith("c.png") ? never : pngFile;
      },
      transferBudgetMs: 100,
      budgetMs: 200,
    });

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(signals.at(-1)?.aborted).toBe(true);
    expect(result).toEqual({ embedded: 1, total: 3 });
    expect(calls.saves[0].body.markdown).toBe(
      "![A](/files/res_a/a.png)\n\n![B](https://cdn.example.com/b.png)\n\n![C](https://cdn.example.com/c.png)",
    );
  });

  test("gives up on the rewrite when the server does not answer in time", async () => {
    const markdown = "![A](https://cdn.example.com/a.png)";
    const { client } = createClient();
    const startedAt = Date.now();
    const result = await embedPageImages({ ...client, updateDoc: () => new Promise(() => {}) }, {
      docId: "doc_1",
      markdown,
      created,
      images: pageImageRefs(markdown, "https://example.com"),
      download: onlyFrom(["https://cdn.example.com/a.png"]),
      transferBudgetMs: 50,
      budgetMs: 100,
    });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(result).toEqual({ embedded: 0, total: 1 });
  });

  test("stops reading a body as soon as it exceeds the limit", async () => {
    let pulled = 0;
    const stream = new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024));
        if (pulled > 100) controller.close();
      },
    });
    expect(await readBodyWithLimit(new Response(stream), 4096)).toBeNull();
    expect(pulled).toBeLessThan(10);
    expect(await readBodyWithLimit(new Response(new Uint8Array(10)), 4096)).toHaveLength(10);
    expect(await readBodyWithLimit(
      new Response(new Uint8Array(10), { headers: { "content-length": "9999" } }),
      4096,
    )).toBeNull();
  });

  test("page and selection clips copy their images after the note is created", () => {
    const background = readFileSync(new URL("./src/background.ts", import.meta.url), "utf8");
    expect(background).toContain("return embedClipImages(settings, created.doc, contentMarkdown, page.url, tabId, null);");
    expect(background).toContain("await embedClipImages(settings, created.doc, contentMarkdown, sourceUrl, tabId, frameId);");
    expect(background).toContain("func: readPageImageInPage");
  });
});
