import { defineConfig, mergeConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import base from "./vitest.config.ts";

class FastestFirst extends BaseSequencer {
  async sort(files: Array<TestSpecification>): Promise<Array<TestSpecification>> {
    const cache = this.ctx.cache;
    const root = this.ctx.config.root;
    const result = (spec: TestSpecification) => cache.getTestSpecificationResult(spec);
    const size = (spec: TestSpecification) =>
      cache.getFileStats(spec.project.name + ":" + spec.moduleId.slice(root.length + 1))?.size ?? Infinity;
    const failed = (spec: TestSpecification) => (result(spec)?.failed ? 0 : 1);
    const duration = (spec: TestSpecification) => result(spec)?.duration ?? Infinity;
    return files
      .slice()
      .sort(
        (a, b) =>
          failed(a) - failed(b) ||
          duration(a) - duration(b) ||
          size(a) - size(b) ||
          (a.moduleId < b.moduleId ? -1 : a.moduleId > b.moduleId ? 1 : 0),
      );
  }
}

export default mergeConfig(base, defineConfig({ test: { sequence: { sequencer: FastestFirst } } }));
