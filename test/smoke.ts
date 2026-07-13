// Local smoke test: drives the serverless handler directly with fake req/res
// objects — no network, no Vercel. Verifies auth gating, the MCP handshake,
// tools/list, and error paths. Exit code 0 = all checks passed.

process.env.MCP_SHARED_SECRET = "test-secret";
delete process.env.COMPANYCAM_API_TOKEN;

import handler from "../api/mcp/[key]";

function fakeRes() {
  const res: any = {
    statusCode: 0,
    body: undefined,
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) {
      res.headers[k] = v;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
    end() {
      return res;
    },
  };
  return res;
}

async function call(method: string, key: string, body?: unknown) {
  const req: any = { method, query: { key }, body };
  const res = fakeRes();
  await handler(req, res);
  return res;
}

async function callBearer(auth: string | undefined, body?: unknown) {
  const req: any = { method: "POST", query: {}, headers: auth ? { authorization: auth } : {}, body };
  const res = fakeRes();
  await handler(req, res);
  return res;
}

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown) {
  if (cond) {
    console.log(`  ok: ${label}`);
  } else {
    failures++;
    console.error(`FAIL: ${label}`, extra !== undefined ? JSON.stringify(extra) : "");
  }
}

async function main() {
  // Wrong secret -> 404
  let res = await call("POST", "wrong-secret", { jsonrpc: "2.0", id: 1, method: "ping" });
  check("wrong secret returns 404", res.statusCode === 404);

  // Bearer auth variants (no path key)
  res = await callBearer("Bearer test-secret", { jsonrpc: "2.0", id: 100, method: "ping" });
  check("Authorization: Bearer <secret> works", res.statusCode === 200 && !!res.body?.result, res.body);
  res = await callBearer("test-secret", { jsonrpc: "2.0", id: 101, method: "ping" });
  check("raw Authorization secret works", res.statusCode === 200 && !!res.body?.result, res.body);
  res = await callBearer("Bearer wrong", { jsonrpc: "2.0", id: 102, method: "ping" });
  check("wrong bearer returns 404", res.statusCode === 404);
  res = await callBearer(undefined, { jsonrpc: "2.0", id: 103, method: "ping" });
  check("no auth at all returns 404", res.statusCode === 404);

  // initialize
  res = await call("POST", "test-secret", {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });
  check("initialize returns 200", res.statusCode === 200, res.body);
  check("initialize echoes protocol version", res.body?.result?.protocolVersion === "2025-06-18", res.body);
  check("initialize reports tools capability", !!res.body?.result?.capabilities?.tools);

  // unknown protocol version -> server picks its latest
  res = await call("POST", "test-secret", {
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { protocolVersion: "1999-01-01" },
  });
  check("unsupported version negotiated down", res.body?.result?.protocolVersion === "2025-06-18", res.body);

  // notifications/initialized -> 202, no body
  res = await call("POST", "test-secret", { jsonrpc: "2.0", method: "notifications/initialized" });
  check("notification returns 202", res.statusCode === 202);

  // tools/list
  res = await call("POST", "test-secret", { jsonrpc: "2.0", id: 3, method: "tools/list" });
  const tools = res.body?.result?.tools;
  check("tools/list returns tools", Array.isArray(tools) && tools.length >= 25, tools?.length);
  check(
    "every tool has name/description/inputSchema",
    Array.isArray(tools) && tools.every((t: any) => t.name && t.description && t.inputSchema?.type === "object")
  );

  // tools/call without token -> isError result mentioning the env var
  res = await call("POST", "test-secret", {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "get_current_user", arguments: {} },
  });
  check("tools/call without token is isError", res.body?.result?.isError === true, res.body);
  check(
    "error message names COMPANYCAM_API_TOKEN",
    JSON.stringify(res.body).includes("COMPANYCAM_API_TOKEN")
  );

  // unknown tool -> JSON-RPC error
  res = await call("POST", "test-secret", {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "nope" },
  });
  check("unknown tool returns -32602", res.body?.error?.code === -32602, res.body);

  // unknown method -> -32601
  res = await call("POST", "test-secret", { jsonrpc: "2.0", id: 6, method: "bogus/method" });
  check("unknown method returns -32601", res.body?.error?.code === -32601, res.body);

  // ping
  res = await call("POST", "test-secret", { jsonrpc: "2.0", id: 7, method: "ping" });
  check("ping returns empty result", res.statusCode === 200 && !!res.body?.result, res.body);

  // batch
  res = await call("POST", "test-secret", [
    { jsonrpc: "2.0", id: 8, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 9, method: "tools/list" },
  ]);
  check("batch returns array of 2", Array.isArray(res.body) && res.body.length === 2, res.body?.length);

  // client JSON-RPC response -> ignored (202)
  res = await call("POST", "test-secret", { jsonrpc: "2.0", id: 11, result: {} });
  check("client response is ignored", res.statusCode === 202, res.body);

  // GET -> 405, DELETE -> 200
  res = await call("GET", "test-secret");
  check("GET returns 405", res.statusCode === 405);
  res = await call("DELETE", "test-secret");
  check("DELETE returns 200", res.statusCode === 200);

  // string body parsing
  res = await call("POST", "test-secret", JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" }));
  check("string body parsed", res.statusCode === 200 && !!res.body?.result, res.body);

  // empty body -> parse error
  res = await call("POST", "test-secret", undefined);
  check("empty body returns 400", res.statusCode === 400);

  console.log(failures === 0 ? "\nAll smoke tests passed." : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
