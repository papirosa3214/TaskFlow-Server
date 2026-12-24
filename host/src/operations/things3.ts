import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BadArgsError, type OperationContext, requireString } from "./types.js";

/** Source of truth shared with the Things MCP implementation. */
const CONTRACT_PATH = path.join(os.homedir(), ".hermes", "scripts", "things_tools_contract.json");
const SCRIPT = path.join(os.homedir(), ".hermes", "scripts", "things_mcp_server.py");
const PYTHON = path.join(os.homedir(), ".hermes", "mcp", ".venv", "bin", "python3");

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
}

export interface ThingsToolDefinition {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
}

export interface ThingsToolsContract {
  version: number;
  tools: ThingsToolDefinition[];
}

export type ThingsTool = string;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSchema = (value: unknown): value is JsonSchema => {
  if (!isRecord(value)) return false;
  if (value.type !== undefined && typeof value.type !== "string" &&
      (!Array.isArray(value.type) || value.type.some((type) => typeof type !== "string"))) return false;
  if (value.required !== undefined &&
      (!Array.isArray(value.required) || value.required.some((name) => typeof name !== "string"))) return false;
  if (value.enum !== undefined && !Array.isArray(value.enum)) return false;
  if (value.properties !== undefined &&
      (!isRecord(value.properties) || Object.values(value.properties).some((schema) => !isSchema(schema)))) return false;
  if (value.items !== undefined && !isSchema(value.items)) return false;
  return true;
};

/** Read and structurally validate the shared contract on every operation. */
export function loadThingsToolsContract(): ThingsToolsContract {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(CONTRACT_PATH, "utf8"));
  } catch (error) {
    throw new Error(`Не удалось прочитать контракт Things ${CONTRACT_PATH}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.tools)) {
    throw new Error("Контракт Things должен содержать version: 1 и массив tools");
  }
  const seen = new Set<string>();
  const tools: ThingsToolDefinition[] = [];
  for (const candidate of parsed.tools) {
    if (!isRecord(candidate) || typeof candidate.name !== "string" || !candidate.name.trim() ||
        !isSchema(candidate.inputSchema)) {
      throw new Error("В контракте Things найдено некорректное описание инструмента");
    }
    if (seen.has(candidate.name)) throw new Error(`В контракте Things повторяется инструмент «${candidate.name}»`);
    seen.add(candidate.name);
    tools.push({
      name: candidate.name,
      ...(typeof candidate.description === "string" ? { description: candidate.description } : {}),
      inputSchema: candidate.inputSchema,
    });
  }
  return { version: 1, tools };
}

function toolDefinition(name: string, contract = loadThingsToolsContract()): ThingsToolDefinition {
  const tool = contract.tools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new BadArgsError(`«${name}» — не инструмент Things3. Доступны: ${contract.tools.map(({ name: toolName }) => toolName).join(", ")}`);
  }
  return tool;
}

export function проверитьИмя(имя: string): ThingsTool {
  return toolDefinition(имя).name;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "object": return isRecord(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    default: throw new Error(`Контракт Things использует неподдерживаемый JSON Schema type «${type}»`);
  }
}

function validateValue(value: unknown, schema: JsonSchema, at: string): void {
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length > 0 && !types.some((type) => matchesType(value, type))) {
    throw new BadArgsError(`${at}: ожидался тип ${types.join(" или ")}`);
  }
  if (schema.enum && !schema.enum.some((allowed) => JSON.stringify(allowed) === JSON.stringify(value))) {
    throw new BadArgsError(`${at}: значение не входит в enum контракта`);
  }
  if (schema.required || schema.properties) {
    if (!isRecord(value)) throw new BadArgsError(`${at}: ожидался объект`);
    for (const key of schema.required ?? []) {
      if (!(key in value) || value[key] === undefined) throw new BadArgsError(`${at}.${key}: обязательное поле`);
    }
    for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
      if (key in value) validateValue(value[key], childSchema, `${at}.${key}`);
    }
  }
  if (schema.items !== undefined) {
    if (!Array.isArray(value)) throw new BadArgsError(`${at}: ожидался массив`);
    value.forEach((item, index) => validateValue(item, schema.items!, `${at}[${index}]`));
  }
}

export function validateThingsToolArguments(name: string, args: Record<string, unknown>): void {
  const definition = toolDefinition(name);
  validateValue(args, definition.inputSchema, "arguments");
}

function responseText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

/** Parse the MCP tools/call response and preserve both protocol and tool errors. */
export function parseMcpCallResponse(stdout: string): string {
  const lines = stdout.split("\n").filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let message: unknown;
    try {
      message = JSON.parse(lines[index]!);
    } catch {
      continue;
    }
    if (!isRecord(message) || message.id !== 2) continue;
    if (isRecord(message.error)) {
      const error = typeof message.error.message === "string" ? message.error.message : JSON.stringify(message.error);
      throw new Error(`Things3 вернул ошибку MCP: ${error}`);
    }
    if (!isRecord(message.result)) throw new Error("Things3 вернул некорректный ответ MCP");
    const text = responseText(message.result.content);
    if (message.result.isError === true) throw new Error(`Things3 вернул ошибку инструмента: ${text || "неизвестная ошибка"}`);
    return text;
  }
  throw new Error("Things3 не ответил на вызов");
}

/** MCP adapter used by the host. Tests inject a fake executor and never touch Things. */
export type Исполнитель = (
  запрос: { tool: string; arguments: Record<string, unknown> },
) => Promise<string>;

export const вызватьСкрипт: Исполнитель = async ({ tool, arguments: аргументы }) =>
  new Promise<string>((resolve, reject) => {
    const запросы = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "taskflow-host", version: "1.0.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: аргументы } },
    ].map((message) => JSON.stringify(message) + "\n").join("");

    const child = execFile(
      PYTHON,
      [SCRIPT],
      { encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && !stdout) {
          reject(new Error(`Things3 недоступен: ${(stderr || error.message).trim().split("\n")[0]}`));
          return;
        }
        try {
          resolve(parseMcpCallResponse(stdout));
        } catch (parseError) {
          reject(parseError instanceof Error ? parseError : new Error(String(parseError)));
        }
      },
    );
    child.stdin?.end(запросы);
  });

export interface Things3Result {
  tool: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  result: string;
}

export const things3 = async (
  args: Record<string, unknown>,
  _context: OperationContext,
  исполнитель: Исполнитель = вызватьСкрипт,
): Promise<Things3Result> => {
  const tool = requireString(args, "tool");
  const contract = loadThingsToolsContract();
  const definition = toolDefinition(tool, contract);

  const сырые = args.arguments;
  let аргументы: Record<string, unknown>;
  if (сырые === undefined || сырые === null) {
    аргументы = {};
  } else if (isRecord(сырые)) {
    аргументы = сырые;
  } else {
    throw new BadArgsError("«arguments» должен быть объектом");
  }
  validateValue(аргументы, definition.inputSchema, "arguments");

  const result = await исполнитель({ tool: definition.name, arguments: аргументы });
  return {
    tool: definition.name,
    arguments: аргументы,
    ok: true,
    result: result.trim() || "(Things3 вернул пустой ответ)",
  };
};

export const things3OpName = "things3";
