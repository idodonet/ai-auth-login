type Wire = Record<string, any>;

/** Scope cleanup to schemas: argument keys such as title/default/const are user data. */
function schema(value: unknown, tool: boolean, placeholder: boolean): Wire {
  const root = value;
  let visited = 0;
  const visit = (raw: unknown, active: Set<string>, depth: number): Wire => {
    if (++visited > 10_000 || depth > 100)
      throw new Error("Antigravity schema is too large or deeply nested");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    let node: Wire = { ...raw };
    const hints: string[] = [];
    if (typeof node.$ref === "string") {
      const ref = node.$ref;
      let target: any = root;
      if (ref.startsWith("#/")) {
        for (const key of ref
          .slice(2)
          .split("/")
          .map((part: string) => part.replaceAll("~1", "/").replaceAll("~0", "~")))
          target = target && Object.hasOwn(target, key) ? target[key] : undefined;
      } else target = undefined;
      if (target && !active.has(ref) && depth < 64) {
        const next = new Set(active);
        next.add(ref);
        node = { ...visit(target, next, depth + 1), ...node };
      } else hints.push(`Reference: ${ref}`);
      delete node.$ref;
    }
    for (const key of ["allOf", "anyOf", "oneOf"]) {
      if (!Array.isArray(node[key])) continue;
      const branches: Wire[] = node[key].map((part: unknown) => visit(part, active, depth + 1));
      if (key === "allOf") {
        for (const part of branches) {
          if (part.properties) node.properties = { ...part.properties, ...node.properties };
          if (part.required)
            node.required = [...new Set([...(node.required ?? []), ...part.required])];
          node.type ??= part.type;
        }
      } else {
        const nonnull = branches.filter((part) => part.type !== "null");
        if (nonnull.length !== branches.length) node.nullable = true;
        const strongest = nonnull.sort(
          (a, b) => Object.keys(b.properties ?? b).length - Object.keys(a.properties ?? a).length,
        )[0];
        if (strongest) node = { ...strongest, ...node };
      }
      delete node[key];
    }
    if (Array.isArray(node.type)) {
      if (node.type.includes("null")) node.nullable = true;
      node.type = node.type.find((type: unknown) => type !== "null") ?? "string";
    }
    if (node.properties && typeof node.properties === "object" && !Array.isArray(node.properties)) {
      node.type = "object";
      node.properties = Object.fromEntries(
        Object.entries(node.properties).map(([key, part]) => [key, visit(part, active, depth + 1)]),
      );
    }
    if (node.items && !node.type) node.type = "array";
    if (String(node.type).toLowerCase() === "array")
      node.items = visit(node.items ?? { type: "string" }, active, depth + 1);
    else delete node.items;
    if (Array.isArray(node.required))
      node.required = node.required.filter(
        (key: unknown) => typeof key === "string" && Object.hasOwn(node.properties ?? {}, key),
      );
    if (node.const !== undefined && !tool) node.enum = [node.const];
    const allowed = new Set([
      "type",
      "properties",
      "items",
      "required",
      "description",
      "nullable",
      "enum",
      "additionalProperties",
    ]);
    for (const key of Object.keys(node)) {
      if (allowed.has(key)) continue;
      if (!["$defs", "definitions", "$schema", "$id"].includes(key))
        hints.push(`${key}: ${JSON.stringify(node[key])}`);
      delete node[key];
    }
    if (node.enum && (tool || node.enum.some((item: unknown) => typeof item === "boolean"))) {
      hints.push(`enum: ${JSON.stringify(node.enum)}`);
      delete node.enum;
    }
    if (node.additionalProperties !== false || tool) delete node.additionalProperties;
    if (hints.length) node.description = [node.description, ...hints].filter(Boolean).join("; ");
    if (
      placeholder &&
      String(node.type).toLowerCase() === "object" &&
      !Object.keys(node.properties ?? {}).length
    ) {
      node.properties = {
        reason: {
          type: "string",
          description: "Brief explanation of why you are calling this tool",
        },
      };
      node.required = ["reason"];
    }
    return node;
  };
  return visit(value, new Set(), 0);
}

export function prepareAntigravityRequest(
  request: Wire,
  model: string,
  count: boolean,
  cleanSchemas = true,
): void {
  delete request.safetySettings;
  if (count) {
    for (const key of ["sessionId", "toolConfig", "labels"]) delete request[key];
    return;
  }
  const claude = model.includes("claude");
  if (!claude && Array.isArray(request.contents) && request.contents.length) {
    for (const content of request.contents)
      if (content.parts?.some((part: Wire) => part.functionResponse)) content.role = "user";
    if (request.contents[0].role === "model")
      request.contents.unshift({ role: "user", parts: [{ text: "" }] });
    if (["model", "assistant"].includes(request.contents.at(-1).role))
      request.contents.push({ role: "user", parts: [{ text: "" }] });
  }
  if (!cleanSchemas) return;
  const placeholder = claude || /gemini-3(?:\.1)?-pro/.test(model);
  for (const tool of request.tools ?? [])
    for (const declaration of tool.functionDeclarations ?? []) {
      if (declaration.parametersJsonSchema) {
        declaration.parameters = declaration.parametersJsonSchema;
        delete declaration.parametersJsonSchema;
      }
      if (declaration.parameters)
        declaration.parameters = schema(declaration.parameters, true, placeholder);
    }
  for (const key of ["responseSchema", "responseJsonSchema"])
    if (request.generationConfig?.[key])
      request.generationConfig[key] = schema(request.generationConfig[key], false, false);
}
