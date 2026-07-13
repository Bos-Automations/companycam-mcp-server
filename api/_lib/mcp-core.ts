// CompanyCam remote MCP server — stateless Streamable HTTP transport.
// Zero runtime dependencies: hand-rolled JSON-RPC 2.0 over POST per the MCP spec.
// Two equivalent auth modes against MCP_SHARED_SECRET:
//   /mcp/<secret>                           (claude.ai custom-connector dialog)
//   /mcp + "Authorization: Bearer <secret>"  (Claude Tag "Connect an app" credentials)

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { timingSafeEqual } from "node:crypto";

const API_BASE = "https://api.companycam.com/v2";
const SERVER_INFO = { name: "companycam-mcp", version: "1.0.0" };
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

// ---------------------------------------------------------------------------
// CompanyCam API client
// ---------------------------------------------------------------------------

interface CcOptions {
  query?: Record<string, unknown>;
  body?: unknown;
  actingUser?: string;
}

async function cc(method: string, path: string, opts: CcOptions = {}) {
  const token = process.env.COMPANYCAM_API_TOKEN;
  if (!token) {
    throw new Error(
      "COMPANYCAM_API_TOKEN is not set on the server. Add it in Vercel > companycam-mcp > Settings > Environment Variables, then redeploy."
    );
  }
  const url = new URL(API_BASE + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) {
      // Documented OpenAPI format: repeated bare params (name=a&name=b)
      for (const item of v) url.searchParams.append(k, String(item));
    } else {
      url.searchParams.set(k, String(v));
    }
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (opts.actingUser) headers["X-CompanyCam-User"] = opts.actingUser;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(url.toString(), {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const detail = typeof data === "string" ? data : JSON.stringify(data);
    throw new Error(`CompanyCam API ${res.status} for ${method} ${path}: ${detail}`);
  }
  // Surface pagination cursors/counters when CompanyCam sends them.
  const pagination: Record<string, string> = {};
  for (const h of ["x-next-cursor", "x-prev-cursor", "x-page", "x-per-page", "x-total"]) {
    const val = res.headers.get(h);
    if (val) pagination[h] = val;
  }
  return Object.keys(pagination).length > 0 ? { data, pagination } : { data };
}

// Photos carry a `uris` array with one entry per rendition; collapse it to a
// {type: url} map so chat responses stay small.
function slimPhoto(p: any) {
  if (!p || typeof p !== "object" || !Array.isArray(p.uris)) return p;
  const uris = Object.fromEntries(p.uris.map((u: any) => [u.type, u.uri ?? u.url]));
  return { ...p, uris };
}

function slimPhotos(result: { data: unknown; pagination?: Record<string, string> }) {
  if (Array.isArray(result.data)) return { ...result, data: result.data.map(slimPhoto) };
  return { ...result, data: slimPhoto(result.data) };
}

// Accepts a unix timestamp (number or numeric string) or an ISO 8601 date.
function toUnix(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "number") return Math.floor(v);
  if (typeof v === "string") {
    if (/^\d+$/.test(v)) return parseInt(v, 10);
    const t = Date.parse(v);
    if (!isNaN(t)) return Math.floor(t / 1000);
  }
  throw new Error(`Invalid timestamp/date: ${JSON.stringify(v)}`);
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: any) => Promise<unknown>;
}

const paging = {
  page: { type: "integer", description: "Page number (offset pagination)" },
  per_page: { type: "integer", description: "Results per page (default 50, max 100)" },
};

const coordinatesSchema = {
  type: "object",
  description: "Geo coordinates",
  properties: {
    lat: { type: "number", description: "Latitude" },
    lon: { type: "number", description: "Longitude" },
  },
  required: ["lat", "lon"],
};

const addressSchema = {
  type: "object",
  description: "Street address",
  properties: {
    street_address_1: { type: "string" },
    street_address_2: { type: "string" },
    city: { type: "string" },
    state: { type: "string" },
    postal_code: { type: "string" },
    country: { type: "string" },
  },
};

const actingUserProp = {
  acting_user_email: {
    type: "string",
    description:
      "Optional email of the CompanyCam user to attribute this action to (X-CompanyCam-User header). Defaults to the token owner.",
  },
};

function obj(properties: Record<string, unknown>, required: string[] = []) {
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

const TOOLS: Tool[] = [
  // --- Company & users ---
  {
    name: "get_company",
    description: "Retrieve the CompanyCam company for the authenticated account.",
    inputSchema: obj({}),
    run: () => cc("GET", "/company"),
  },
  {
    name: "get_current_user",
    description: "Retrieve the CompanyCam user that owns the API token.",
    inputSchema: obj({}),
    run: () => cc("GET", "/users/current"),
  },
  {
    name: "list_users",
    description: "List all users in the CompanyCam account.",
    inputSchema: obj({ ...paging }),
    run: (a) => cc("GET", "/users", { query: { page: a.page, per_page: a.per_page } }),
  },
  // --- Projects ---
  {
    name: "list_projects",
    description:
      "List CompanyCam projects, sorted by most recent activity. Filter by name/address with `query` or by modification date with `modified_since`.",
    inputSchema: obj({
      query: { type: "string", description: "Filter by project name or address line 1" },
      modified_since: {
        type: "string",
        description: "ISO 8601 date-time; only return projects modified on/after this",
      },
      ...paging,
    }),
    run: (a) =>
      cc("GET", "/projects", {
        query: { query: a.query, modified_since: a.modified_since, page: a.page, per_page: a.per_page },
      }),
  },
  {
    name: "get_project",
    description: "Retrieve a single project by ID.",
    inputSchema: obj({ project_id: { type: "string", description: "Project ID" } }, ["project_id"]),
    run: (a) => cc("GET", `/projects/${encodeURIComponent(a.project_id)}`),
  },
  {
    name: "create_project",
    description: "Create a new CompanyCam project.",
    inputSchema: obj(
      {
        name: { type: "string", description: "Project name" },
        address: addressSchema,
        coordinates: coordinatesSchema,
        ...actingUserProp,
      },
      ["name"]
    ),
    run: (a) =>
      cc("POST", "/projects", {
        body: { name: a.name, address: a.address, coordinates: a.coordinates },
        actingUser: a.acting_user_email,
      }),
  },
  {
    name: "update_project",
    description: "Update a project's name, address, or coordinates.",
    inputSchema: obj(
      {
        project_id: { type: "string" },
        name: { type: "string" },
        address: addressSchema,
        coordinates: coordinatesSchema,
      },
      ["project_id"]
    ),
    run: (a) =>
      cc("PUT", `/projects/${encodeURIComponent(a.project_id)}`, {
        body: { name: a.name, address: a.address, coordinates: a.coordinates },
      }),
  },
  {
    name: "archive_project",
    description: "Archive a project (reversible via restore_project).",
    inputSchema: obj({ project_id: { type: "string" } }, ["project_id"]),
    run: (a) => cc("PATCH", `/projects/${encodeURIComponent(a.project_id)}/archive`),
  },
  {
    name: "restore_project",
    description: "Restore a previously archived project.",
    inputSchema: obj({ project_id: { type: "string" } }, ["project_id"]),
    run: (a) => cc("PUT", `/projects/${encodeURIComponent(a.project_id)}/restore`),
  },
  {
    name: "update_project_notepad",
    description: "Replace the notepad (free-form notes) on a project.",
    inputSchema: obj({ project_id: { type: "string" }, notepad: { type: "string" } }, [
      "project_id",
      "notepad",
    ]),
    run: (a) =>
      cc("PUT", `/projects/${encodeURIComponent(a.project_id)}/notepad`, {
        body: { notepad: a.notepad },
      }),
  },
  {
    name: "list_project_assigned_users",
    description: "List users assigned to a project.",
    inputSchema: obj({ project_id: { type: "string" }, ...paging }, ["project_id"]),
    run: (a) =>
      cc("GET", `/projects/${encodeURIComponent(a.project_id)}/assigned_users`, {
        query: { page: a.page, per_page: a.per_page },
      }),
  },
  {
    name: "assign_user_to_project",
    description: "Assign a user to a project.",
    inputSchema: obj(
      { project_id: { type: "string" }, user_id: { type: "string" }, ...actingUserProp },
      ["project_id", "user_id"]
    ),
    run: (a) =>
      cc(
        "PUT",
        `/projects/${encodeURIComponent(a.project_id)}/assigned_users/${encodeURIComponent(a.user_id)}`,
        { actingUser: a.acting_user_email }
      ),
  },
  {
    name: "list_project_documents",
    description: "List documents attached to a project.",
    inputSchema: obj({ project_id: { type: "string" }, ...paging }, ["project_id"]),
    run: (a) =>
      cc("GET", `/projects/${encodeURIComponent(a.project_id)}/documents`, {
        query: { page: a.page, per_page: a.per_page },
      }),
  },
  {
    name: "list_project_comments",
    description: "List comments on a project.",
    inputSchema: obj({ project_id: { type: "string" }, ...paging }, ["project_id"]),
    run: (a) =>
      cc("GET", `/projects/${encodeURIComponent(a.project_id)}/comments`, {
        query: { page: a.page, per_page: a.per_page },
      }),
  },
  {
    name: "add_project_comment",
    description: "Add a comment to a project.",
    inputSchema: obj(
      { project_id: { type: "string" }, content: { type: "string" }, ...actingUserProp },
      ["project_id", "content"]
    ),
    run: (a) =>
      cc("POST", `/projects/${encodeURIComponent(a.project_id)}/comments`, {
        body: { comment: { content: a.content } },
        actingUser: a.acting_user_email,
      }),
  },
  // --- Photos ---
  {
    name: "list_project_photos",
    description: "List photos in a specific project, most recent first.",
    inputSchema: obj(
      {
        project_id: { type: "string" },
        start_date: {
          type: "string",
          description: "Unix timestamp or ISO date; photos captured on/after this",
        },
        end_date: {
          type: "string",
          description: "Unix timestamp or ISO date; photos captured on/before this",
        },
        tag_ids: { type: "array", items: { type: "string" }, description: "Filter by tag IDs" },
        user_ids: { type: "array", items: { type: "string" }, description: "Filter by capturing user IDs" },
        after: { type: "string", description: "Forward cursor (from x-next-cursor); do not combine with page" },
        before: { type: "string", description: "Backward cursor (from x-prev-cursor); do not combine with page" },
        ...paging,
      },
      ["project_id"]
    ),
    run: async (a) =>
      slimPhotos(
        await cc("GET", `/projects/${encodeURIComponent(a.project_id)}/photos`, {
          query: {
            start_date: toUnix(a.start_date),
            end_date: toUnix(a.end_date),
            tag_ids: a.tag_ids,
            user_ids: a.user_ids,
            after: a.after,
            before: a.before,
            page: a.page,
            per_page: a.per_page,
          },
        })
      ),
  },
  {
    name: "list_photos",
    description:
      "List photos across the whole account, most recent first. Filter by project, user, group, tag, or capture date.",
    inputSchema: obj({
      project_ids: { type: "array", items: { type: "string" } },
      user_ids: { type: "array", items: { type: "string" } },
      group_ids: { type: "array", items: { type: "string" } },
      tag_ids: { type: "array", items: { type: "string" } },
      start_date: { type: "string", description: "Unix timestamp or ISO date; captured on/after" },
      end_date: { type: "string", description: "Unix timestamp or ISO date; captured on/before" },
      after: { type: "string", description: "Forward cursor (from x-next-cursor); do not combine with page" },
      before: { type: "string", description: "Backward cursor (from x-prev-cursor); do not combine with page" },
      ...paging,
    }),
    run: async (a) =>
      slimPhotos(
        await cc("GET", "/photos", {
          query: {
            project_ids: a.project_ids,
            user_ids: a.user_ids,
            group_ids: a.group_ids,
            tag_ids: a.tag_ids,
            start_date: toUnix(a.start_date),
            end_date: toUnix(a.end_date),
            after: a.after,
            before: a.before,
            page: a.page,
            per_page: a.per_page,
          },
        })
      ),
  },
  {
    name: "get_photo",
    description: "Retrieve a single photo by ID (includes rendition URLs).",
    inputSchema: obj({ photo_id: { type: "string" } }, ["photo_id"]),
    run: async (a) => slimPhotos(await cc("GET", `/photos/${encodeURIComponent(a.photo_id)}`)),
  },
  {
    name: "add_photo",
    description:
      "Add a photo to a project. The image must already be hosted at a publicly accessible URL (`uri`); CompanyCam downloads it from there.",
    inputSchema: obj(
      {
        project_id: { type: "string" },
        uri: { type: "string", description: "Publicly accessible URL of the image file" },
        captured_at: {
          type: "string",
          description: "Unix timestamp or ISO date the photo was captured. Defaults to now.",
        },
        description: { type: "string", description: "Photo description" },
        tags: { type: "array", items: { type: "string" }, description: "Tag names to apply" },
        coordinates: coordinatesSchema,
        ...actingUserProp,
      },
      ["project_id", "uri"]
    ),
    run: (a) =>
      cc("POST", `/projects/${encodeURIComponent(a.project_id)}/photos`, {
        body: {
          photo: {
            uri: a.uri,
            captured_at: toUnix(a.captured_at) ?? Math.floor(Date.now() / 1000),
            description: a.description,
            tags: a.tags,
            coordinates: a.coordinates,
          },
        },
        actingUser: a.acting_user_email,
      }),
  },
  {
    name: "update_photo_description",
    description: "Set or replace the description on a photo.",
    inputSchema: obj({ photo_id: { type: "string" }, description: { type: "string" } }, [
      "photo_id",
      "description",
    ]),
    run: (a) =>
      cc("POST", `/photos/${encodeURIComponent(a.photo_id)}/descriptions`, {
        body: { description: a.description },
      }),
  },
  {
    name: "list_photo_tags",
    description: "List tags on a photo.",
    inputSchema: obj({ photo_id: { type: "string" } }, ["photo_id"]),
    run: (a) => cc("GET", `/photos/${encodeURIComponent(a.photo_id)}/tags`),
  },
  {
    name: "add_photo_tags",
    description: "Add one or more tags (by name) to a photo. Creates tags that don't exist yet.",
    inputSchema: obj(
      { photo_id: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
      ["photo_id", "tags"]
    ),
    run: (a) =>
      cc("POST", `/photos/${encodeURIComponent(a.photo_id)}/tags`, { body: { tags: a.tags } }),
  },
  {
    name: "list_photo_comments",
    description: "List comments on a photo.",
    inputSchema: obj({ photo_id: { type: "string" }, ...paging }, ["photo_id"]),
    run: (a) =>
      cc("GET", `/photos/${encodeURIComponent(a.photo_id)}/comments`, {
        query: { page: a.page, per_page: a.per_page },
      }),
  },
  {
    name: "add_photo_comment",
    description: "Add a comment to a photo.",
    inputSchema: obj(
      { photo_id: { type: "string" }, content: { type: "string" }, ...actingUserProp },
      ["photo_id", "content"]
    ),
    run: (a) =>
      cc("POST", `/photos/${encodeURIComponent(a.photo_id)}/comments`, {
        body: { comment: { content: a.content } },
        actingUser: a.acting_user_email,
      }),
  },
  // --- Tags ---
  {
    name: "list_tags",
    description: "List all tags in the account, sorted alphabetically.",
    inputSchema: obj({ ...paging }),
    run: (a) => cc("GET", "/tags", { query: { page: a.page, per_page: a.per_page } }),
  },
  {
    name: "create_tag",
    description: "Create a new tag.",
    inputSchema: obj({ display_value: { type: "string", description: "Tag name" } }, ["display_value"]),
    run: (a) => cc("POST", "/tags", { body: { tag: { display_value: a.display_value } } }),
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 / MCP Streamable HTTP handling
// ---------------------------------------------------------------------------

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
};

function rpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function handleMessage(msg: JsonRpcMessage): Promise<object | null> {
  // JSON-RPC responses from the client (e.g. to server pings): ignore per spec.
  if (msg?.result !== undefined || msg?.error !== undefined) return null;
  // Malformed entries.
  if (typeof msg?.method !== "string") {
    return msg?.id !== undefined
      ? rpcError(msg.id ?? null, -32600, "Invalid Request")
      : null;
  }
  const isNotification = msg.id === undefined || msg.id === null;
  const id = msg.id ?? null;

  try {
    switch (msg.method) {
      case "initialize": {
        const requested = msg.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        return rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            "Remote MCP server for the CompanyCam API (projects, photos, tags, comments, users). " +
            "Photo uploads require the image to already be hosted at a public URL. " +
            "List results are paginated via page/per_page.",
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, {
          tools: TOOLS.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        });
      case "tools/call": {
        const tool = TOOL_MAP.get(msg.params?.name);
        if (!tool) return rpcError(id, -32602, `Unknown tool: ${msg.params?.name}`);
        try {
          const result = await tool.run(msg.params?.arguments ?? {});
          return rpcResult(id, {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          });
        } catch (e: any) {
          // Tool execution failures are results, not protocol errors.
          return rpcResult(id, {
            content: [{ type: "text", text: `Error: ${e?.message ?? String(e)}` }],
            isError: true,
          });
        }
      }
      default:
        // Unknown notifications (incl. notifications/*) are dropped silently.
        return isNotification ? null : rpcError(id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (e: any) {
    return isNotification ? null : rpcError(id, -32603, `Internal error: ${e?.message ?? String(e)}`);
  }
}

function secretMatches(provided: unknown): boolean {
  const expected = process.env.MCP_SHARED_SECRET;
  if (!expected || typeof provided !== "string" || provided.length === 0) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearerSecret(req: VercelRequest): string | undefined {
  const h = req.headers?.authorization;
  if (typeof h !== "string") return undefined;
  return h.replace(/^Bearer\s+/i, "").trim();
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version"
  );

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  // Auth: secret path segment OR Authorization bearer, both against the same secret.
  if (!secretMatches(req.query.key) && !secretMatches(bearerSecret(req))) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  if (req.method === "DELETE") {
    // Stateless server: nothing to terminate.
    res.status(200).end();
    return;
  }
  if (req.method !== "POST") {
    // No standalone SSE stream; clients fall back to plain request/response.
    res.status(405).json(rpcError(null, -32000, "Method Not Allowed: use POST"));
    return;
  }

  let body: unknown = req.body;
  if (Buffer.isBuffer(body)) body = body.toString("utf8");
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      res.status(400).json(rpcError(null, -32700, "Parse error"));
      return;
    }
  }
  if (body === undefined || body === null) {
    res.status(400).json(rpcError(null, -32700, "Parse error: empty body"));
    return;
  }

  const messages: JsonRpcMessage[] = Array.isArray(body) ? body : [body as JsonRpcMessage];
  const responses = (await Promise.all(messages.map(handleMessage))).filter(
    (r): r is object => r !== null
  );

  if (responses.length === 0) {
    res.status(202).end(); // notifications only
    return;
  }
  res.status(200).json(Array.isArray(body) ? responses : responses[0]);
}
