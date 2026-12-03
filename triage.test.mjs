import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { after, test } from "node:test";
import { runInNewContext } from "node:vm";

process.env.PORT = "0";
const { server } = await import("./server.mjs");
if (!server.listening) await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
after(() => new Promise((resolve) => server.close(resolve)));

const post = (body) => fetch(`${origin}/api/triage`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body,
});

test("API rejects missing, blank, non-string and malformed input", async () => {
  for (const body of ["", "{", "null", "{}", '{"text":3}', '{"text":""}', '{"text":"  "}']) {
    const response = await post(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.deepEqual(await response.json(), { status: "invalid_input" });
  }
});

test("API returns a topic and draft for a valid result", async () => {
  const response = await post(JSON.stringify({ text: "Когда будет доставка?" }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "ready",
    topic: "delivery",
    draft: "Спасибо за обращение. Уточним детали заявки.",
  });
});

for (const marker of ["timeout", "error", "bad-json", "bad-topic", "empty-draft"]) {
  test(`API sends [${marker}] to manual review`, async () => {
    const started = performance.now();
    const response = await post(JSON.stringify({ text: `[${marker}]` }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "manual_review", topic: null, draft: null });
    if (marker === "timeout") assert.ok(performance.now() - started < 1_000);
  });
}

test("page replaces an old draft with manual review and ignores stale responses", async () => {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const [, script] = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  let submit;
  const form = { addEventListener: (_event, handler) => { submit = handler; } };
  const message = { value: "", focus() {} };
  const result = { textContent: "" };
  const elements = { form, "#message": message, "#result": result };
  const pending = [];
  runInNewContext(script, {
    document: { querySelector: (selector) => elements[selector] },
    fetch: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  });

  const send = (text) => {
    message.value = text;
    return submit({ preventDefault() {} });
  };
  const reply = (data) => ({ ok: true, status: 200, json: async () => data });
  const showDraft = send("Доставка");
  pending.shift().resolve(reply({ status: "ready", topic: "delivery", draft: "Старый ответ" }));
  await showDraft;
  assert.match(result.textContent, /Старый ответ/);

  const stale = send("Первый запрос");
  const latest = send("Второй запрос");
  const [first, second] = pending;
  second.resolve(reply({ status: "manual_review", topic: null, draft: null }));
  await latest;
  assert.match(result.textContent, /Нужен ручной разбор/);
  first.resolve(reply({ status: "ready", topic: "other", draft: "Запоздалый черновик" }));
  await stale;
  assert.doesNotMatch(result.textContent, /Черновик|Старый ответ/);
  assert.match(result.textContent, /Нужен ручной разбор/);
});
