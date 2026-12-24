import {describe, expect, it} from "vitest";
import {parseMacMemory, parseMacGPU, cpuLoad} from "../src/operations/hardware_metrics.js";
describe("hardware metrics: real counters, not invented data",()=>{
  it("uses a delta rather than cumulative CPU lifetime",()=>{
    expect(cpuLoad({idle: 200,total: 300},{idle:250,total:400})).toBe(50);
    expect(cpuLoad({idle:200,total:300},{idle:200,total:300})).toBeNull();
  });
  it("subtracts reclaimable file-backed pages and includes compressor",()=>{
    const vm=`Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages active: 100.\nPages inactive: 40.\nPages speculative: 5.\nPages wired down: 50.\nPages purgeable: 5.\nFile-backed pages: 30.\nPages occupied by compressor: 20.\n`;
    expect(parseMacMemory(vm, 400 * 16384)?.used_bytes).toBe(180 * 16384);
    expect(parseMacMemory("unavailable",400 * 16384)).toBeNull();
  });
  it("reads only real GPU utilization; missing counters stay unavailable",()=>{
    expect(parseMacGPU('"PerformanceStatistics" = {"Device Utilization %"=49,"Renderer Utilization %"=45}')?.load_percent).toBe(49);
    expect(parseMacGPU('"Renderer Utilization %"=45')).toBeNull();
  });
});
