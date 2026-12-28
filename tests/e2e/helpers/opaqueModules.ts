import { REPO_ROOT } from "./cockpitHarness.ts";

export type OpaqueModule = Record<string, unknown>;

export async function loadOpaqueModule(relPath: string): Promise<OpaqueModule> {
  const fullUrl = new URL(`file://${REPO_ROOT}/${relPath.replace(/^\/+/, "")}`).href;
  return (await import(fullUrl)) as OpaqueModule;
}

export type AnyCtor = new (...args: unknown[]) => Record<string, unknown>;
export type AnyFn = (...args: unknown[]) => unknown;

export function getExportedCtor(mod: OpaqueModule, name: string): AnyCtor {
  const val = mod[name];
  if (typeof val !== "function") {
    throw new Error(`Expected exported constructor "${name}" to be a function`);
  }
  return val as AnyCtor;
}

export function getExportedFn(mod: OpaqueModule, name: string): AnyFn {
  const val = mod[name];
  if (typeof val !== "function") {
    throw new Error(`Expected exported function "${name}" to be a function`);
  }
  return val as AnyFn;
}

export function callMethod<T = unknown>(
  target: Record<string, unknown>,
  methodName: string,
  ...args: unknown[]
): T {
  const fn = target[methodName];
  if (typeof fn !== "function") {
    throw new Error(`Expected method "${methodName}" on instance`);
  }
  return (fn as (...a: unknown[]) => T).apply(target, args);
}
