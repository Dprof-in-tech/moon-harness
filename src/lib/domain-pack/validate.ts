import { SUPPORT_ROUTE_ID, type DomainPack } from "@/lib/domain-pack/types";

const SOURCE_ID_RE = /^[a-z][a-z0-9_-]*$/;

/** Returns a list of problems; empty means the pack is usable. */
export function validateDomainPack(pack: DomainPack): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();

  if (!pack.app.name.trim()) problems.push("app.name is empty");
  if (pack.sources.length === 0) problems.push("sources is empty");

  for (const source of pack.sources) {
    if (!SOURCE_ID_RE.test(source.id)) {
      problems.push(
        `source id "${source.id}" must match ${SOURCE_ID_RE.source}`,
      );
    }
    if (source.id === SUPPORT_ROUTE_ID) {
      problems.push(`source id "${SUPPORT_ROUTE_ID}" is reserved`);
    }
    if (seen.has(source.id)) {
      problems.push(`duplicate source id "${source.id}"`);
    }
    seen.add(source.id);
    if (!source.routeDescription.trim()) {
      problems.push(`source "${source.id}" has no routeDescription`);
    }
  }

  const checkIds = new Set<string>();
  for (const check of pack.alertChecks ?? []) {
    if (!SOURCE_ID_RE.test(check.id)) {
      problems.push(
        `alert check id "${check.id}" must match ${SOURCE_ID_RE.source}`,
      );
    }
    if (checkIds.has(check.id)) {
      problems.push(`duplicate alert check id "${check.id}"`);
    }
    checkIds.add(check.id);
  }

  if (!seen.has(pack.defaultSourceId)) {
    problems.push(
      `defaultSourceId "${pack.defaultSourceId}" is not a declared source`,
    );
  }

  return problems;
}

export function defineDomainPack(pack: DomainPack): DomainPack {
  const problems = validateDomainPack(pack);
  if (problems.length > 0) {
    throw new Error(`Invalid domain pack: ${problems.join("; ")}`);
  }
  return pack;
}
