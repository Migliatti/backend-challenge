import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

/**
 * Structural rules from ticket 1.1: src/ is split into domain / application /
 * infrastructure / interface, and the domain depends on no framework, ORM or
 * AWS SDK. These are checked on the source tree, so a violation fails the unit
 * suite instead of surfacing in review.
 */
const SRC = dirname(new URL(import.meta.url).pathname);
const LAYERS = ['domain', 'application', 'infrastructure', 'interface'] as const;
const FORBIDDEN_DOMAIN_PACKAGES = ['@nestjs/', '@mikro-orm/', '@aws-sdk/', 'express'];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  for (const match of source.matchAll(/(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specs.push((match[1] ?? match[2]) as string);
  }
  return specs;
}

describe('src layers', () => {
  for (const layer of LAYERS) {
    test(`${layer} layer exists and holds source files`, () => {
      const dir = join(SRC, layer);
      expect(existsSync(dir)).toBe(true);
      expect(sourceFiles(dir).length).toBeGreaterThan(0);
    });
  }
});

describe('application layer', () => {
  test('application orchestrates through ports: it imports neither infrastructure nor interface code', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(join(SRC, 'application'))) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (!spec.startsWith('.')) continue;
        const layer = relative(SRC, resolve(dirname(file), spec)).split('/')[0];
        if (layer === 'infrastructure' || layer === 'interface') {
          offenders.push(`${relative(SRC, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('domain purity', () => {
  const domainFiles = sourceFiles(join(SRC, 'domain'));

  test('domain imports no NestJS, ORM or AWS SDK package', () => {
    const offenders: string[] = [];
    for (const file of domainFiles) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (FORBIDDEN_DOMAIN_PACKAGES.some((pkg) => spec === pkg || spec.startsWith(pkg))) {
          offenders.push(`${relative(SRC, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('domain never imports another layer by relative path', () => {
    const offenders: string[] = [];
    for (const file of domainFiles) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (!spec.startsWith('.')) continue;
        const target = relative(SRC, resolve(dirname(file), spec));
        if (!target.startsWith(`domain${'/'}`) && target !== 'domain') {
          offenders.push(`${relative(SRC, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
