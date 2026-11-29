// ============================================================
// 轻灵 - Tool Spec Consistency Checker (Core 5.0)
// 调用前按 paramSchema 或 JSON Schema parameters 严格校验参数，减少幻觉与无效副作用
// ============================================================

import { ToolDefinition, ToolCall, ToolParam } from "../types.js";

export interface ConsistencyCheckResult {
  ok: boolean;
  warnings: string[];
  error?: string;
}

interface NormalizedParamSpec {
  type?: string;
  required?: boolean;
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

function extractNormalizedSchema(definition: ToolDefinition): Record<string, NormalizedParamSpec> | null {
  if (definition.paramSchema && Object.keys(definition.paramSchema).length > 0) {
    const result: Record<string, NormalizedParamSpec> = {};
    for (const [name, spec] of Object.entries(definition.paramSchema as Record<string, ToolParam>)) {
      result[name] = {
        type: spec.type,
        required: spec.required,
        enum: spec.enum,
        pattern: spec.pattern,
        minLength: spec.minLength,
        maxLength: spec.maxLength,
        minimum: spec.minimum,
        maximum: spec.maximum,
      };
    }
    return result;
  }

  const params = definition.parameters as {
    type?: unknown;
    properties?: Record<string, Record<string, unknown>>;
    required?: unknown;
  } | undefined;
  if (!params || typeof params !== "object" || !params.properties || typeof params.properties !== "object") {
    return null;
  }

  const requiredSet = new Set<string>(
    Array.isArray(params.required)
      ? params.required.filter((item): item is string => typeof item === "string")
      : []
  );
  const result: Record<string, NormalizedParamSpec> = {};
  for (const [name, raw] of Object.entries(params.properties)) {
    if (!raw || typeof raw !== "object") continue;
    result[name] = {
      type: typeof raw.type === "string" ? raw.type : undefined,
      required: requiredSet.has(name),
      enum: Array.isArray(raw.enum) ? raw.enum : undefined,
      pattern: typeof raw.pattern === "string" ? raw.pattern : undefined,
      minLength: typeof raw.minLength === "number" ? raw.minLength : undefined,
      maxLength: typeof raw.maxLength === "number" ? raw.maxLength : undefined,
      minimum: typeof raw.minimum === "number" ? raw.minimum : undefined,
      maximum: typeof raw.maximum === "number" ? raw.maximum : undefined,
    };
  }
  return Object.keys(result).length > 0 ? result : null;
}

function getRuntimeValueType(val: unknown): string {
  if (val === null) return "null";
  if (Array.isArray(val)) return "array";
  return typeof val;
}

export function checkToolConsistency(
  call: ToolCall,
  definition: ToolDefinition
): ConsistencyCheckResult {
  const warnings: string[] = [];
  const args = call.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, warnings, error: "Tool arguments must be a JSON object" };
  }

  const schema = extractNormalizedSchema(definition);
  if (!schema) return { ok: true, warnings: [] };

  for (const [name, p] of Object.entries(schema)) {
    const val = args[name];

    // 1. 必填项检查
    if (p.required && (val === undefined || val === null)) {
      return { ok: false, warnings, error: `Missing required parameter: ${name}` };
    }

    if (val === undefined || val === null) continue;

    // 2. 类型完整检查
    const actualType = getRuntimeValueType(val);
    if (p.type === "number" && (actualType !== "number" || !Number.isFinite(val as number))) {
      return { ok: false, warnings, error: `Type mismatch for ${name}: expected number, got ${actualType}` };
    }
    if (p.type === "integer" && (actualType !== "number" || !Number.isInteger(val as number))) {
      return { ok: false, warnings, error: `Type mismatch for ${name}: expected integer, got ${actualType}` };
    }
    if (p.type === "string" && actualType !== "string") {
      return { ok: false, warnings, error: `Type mismatch for ${name}: expected string, got ${actualType}` };
    }
    if (p.type === "boolean" && actualType !== "boolean") {
      return { ok: false, warnings, error: `Type mismatch for ${name}: expected boolean, got ${actualType}` };
    }
    if (p.type === "array" && actualType !== "array") {
      return { ok: false, warnings, error: `Type mismatch for ${name}: expected array, got ${actualType}` };
    }
    if (p.type === "object" && actualType !== "object") {
      return { ok: false, warnings, error: `Type mismatch for ${name}: expected object, got ${actualType}` };
    }

    // 3. 枚举检查
    if (p.enum && !p.enum.includes(val)) {
      return {
        ok: false,
        warnings,
        error: `Value '${String(val)}' for ${name} is not in enum [${p.enum.map(String).join(", ")}]`,
      };
    }

    // 4. 字符串长度与正则约束
    if (typeof val === "string") {
      if (typeof p.minLength === "number" && val.length < p.minLength) {
        return {
          ok: false,
          warnings,
          error: `Parameter ${name} length (${val.length}) is less than minLength (${p.minLength})`,
        };
      }
      if (typeof p.maxLength === "number" && val.length > p.maxLength) {
        return {
          ok: false,
          warnings,
          error: `Parameter ${name} length (${val.length}) exceeds maxLength (${p.maxLength})`,
        };
      }
      if (p.pattern) {
        try {
          const reg = new RegExp(p.pattern);
          if (!reg.test(val)) {
            warnings.push(`Parameter ${name} does not match recommended pattern: ${p.pattern}`);
          }
        } catch {
          // Ignore malformed schema regex patterns safely
        }
      }
    }

    // 5. 数值边界约束
    if (typeof val === "number") {
      if (typeof p.minimum === "number" && val < p.minimum) {
        return {
          ok: false,
          warnings,
          error: `Parameter ${name} (${val}) is less than minimum (${p.minimum})`,
        };
      }
      if (typeof p.maximum === "number" && val > p.maximum) {
        return {
          ok: false,
          warnings,
          error: `Parameter ${name} (${val}) exceeds maximum (${p.maximum})`,
        };
      }
    }
  }

  return { ok: true, warnings };
}
