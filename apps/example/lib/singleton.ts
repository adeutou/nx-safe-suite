const scope = globalThis as unknown as { exampleApp?: Map<string, unknown> };
const instances = (scope.exampleApp ??= new Map());

/**
 * Next.js can load a module several times: once per bundle, and again after each
 * change in development. What must exist once per process goes through here.
 */
export function singleton<T>(name: string, create: () => T): T {
  if (!instances.has(name)) instances.set(name, create());
  return instances.get(name) as T;
}
