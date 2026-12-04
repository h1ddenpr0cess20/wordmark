import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

// The shared test loader stubs `dompurify` as a pass-through; this suite opts
// in to the real library, bound to a DOM.
const dom = new JSDOM("<!DOCTYPE html><body></body>");
Object.assign(globalThis, { window: dom.window, document: dom.window.document });
const purifyUrl = new URL("../node_modules/dompurify/dist/purify.es.mjs", import.meta.url).href;
const { default: createDOMPurify } = await import(purifyUrl);
(globalThis as unknown as { __realDOMPurify: unknown }).__realDOMPurify = createDOMPurify(dom.window);

const { sanitizeWithMedia } = await import("../src/ts/utils/sanitize.ts");

test("drops form controls but keeps task-list checkboxes, disabled", () => {
  const html = sanitizeWithMedia(
    "<form><input type=\"password\" name=\"key\"><button>Save</button></form>"
    + "<ul><li><input type=\"checkbox\" checked> done</li></ul>",
  );
  assert.ok(!/<form|<button|type="password"/.test(html), html);
  assert.match(html, /<input[^>]*type="checkbox"[^>]*disabled/);
});

test("strips inline styles that let content escape its bubble, keeps the rest", () => {
  const html = sanitizeWithMedia("<div style=\"position:fixed;inset:0;z-index:9999;transform:translateY(-200px);color:red\">overlay</div>");
  assert.ok(!/position|z-index|inset|transform/.test(html), html);
  assert.match(html, /color: red/);
});

test("removes a style attribute left empty after stripping", () => {
  const html = sanitizeWithMedia("<p style=\"position:absolute\">x</p>");
  assert.equal(html, "<p>x</p>");
});

test("namespaces ids so content cannot shadow app elements", () => {
  const html = sanitizeWithMedia("<div id=\"send-button\">x</div>");
  assert.match(html, /id="user-content-send-button"/);
});

test("still allows YouTube embeds and https images", () => {
  const html = sanitizeWithMedia(
    "<iframe src=\"https://www.youtube.com/embed/abc\"></iframe><iframe src=\"https://evil.example/\"></iframe><img src=\"https://example.com/a.png\">",
  );
  assert.ok(html.includes("src=\"https://www.youtube.com/embed/abc\""), html);
  assert.ok(!html.includes("evil.example"));
  assert.match(html, /<img[^>]*expandable-image/);
});
