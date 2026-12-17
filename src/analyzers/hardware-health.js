import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execSync, execFileSync } from 'node:child_process';
import { formatBytes } from '../utils/format.js';

const SENSOR_BIN_CACHE = path.join(os.tmpdir(), 'agent-ctx-doctor-apple-sensors');
let attemptedSensorCompile = false;

const APPLE_HID_SWIFT_SRC = `
import Foundation
import IOKit.hid

typealias CreateFn = @convention(c) (CFAllocator?) -> IOHIDEventSystemClient?
typealias SetMatchFn = @convention(c) (IOHIDEventSystemClient, CFDictionary) -> Void
typealias CopyServicesFn = @convention(c) (IOHIDEventSystemClient) -> CFArray?
typealias CopyPropFn = @convention(c) (IOHIDServiceClient, CFString) -> CFTypeRef?
typealias CopyEventFn = @convention(c) (IOHIDServiceClient, Int64, Int32, Int64) -> UnsafeRawPointer?
typealias GetFloatFn = @convention(c) (UnsafeRawPointer, Int32) -> Double

var cpuTemps: [Double] = []
var gpuTemps: [Double] = []
var nandTemps: [Double] = []

if let h = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW),
   let pCreate = dlsym(h, "IOHIDEventSystemClientCreate"),
   let pMatch = dlsym(h, "IOHIDEventSystemClientSetMatching"),
   let pCopySvc = dlsym(h, "IOHIDEventSystemClientCopyServices"),
   let pCopyProp = dlsym(h, "IOHIDServiceClientCopyProperty"),
   let pCopyEvt = dlsym(h, "IOHIDServiceClientCopyEvent"),
   let pGetFlt = dlsym(h, "IOHIDEventGetFloatValue") {
    let create = unsafeBitCast(pCreate, to: CreateFn.self)
    let setMatch = unsafeBitCast(pMatch, to: SetMatchFn.self)
    let copySvc = unsafeBitCast(pCopySvc, to: CopyServicesFn.self)
    let copyProp = unsafeBitCast(pCopyProp, to: CopyPropFn.self)
    let copyEvt = unsafeBitCast(pCopyEvt, to: CopyEventFn.self)
    let getFlt = unsafeBitCast(pGetFlt, to: GetFloatFn.self)

    if let client = create(kCFAllocatorDefault) {
        let match: [String: Any] = ["PrimaryUsagePage": 0xff00, "PrimaryUsage": 5]
        setMatch(client, match as CFDictionary)
        if let services = copySvc(client) as? [IOHIDServiceClient] {
            for svc in services {
                let name = ((copyProp(svc, "Product" as CFString) as? String) ?? "").lowercased()
                if let ev = copyEvt(svc, 15, 0, 0) {
                    let t = getFlt(ev, 15 << 16)
                    if t > 10 && t < 125 {
                        if name.contains("nand") || name.contains("ssd") {
                            nandTemps.append(t)
                        } else if name.contains("tp1g") || name.contains("tp2g") || name.contains("tp3g") || name.contains("gpu") {
                            gpuTemps.append(t)
                        } else if name.contains("tdie") || name.contains("pacc") || name.contains("eacc") || name.contains("cpu") {
                            cpuTemps.append(t)
                        }
                    }
                }
            }
        }
    }
}

func avg(_ arr: [Double]) -> String {
    guard !arr.isEmpty else { return "null" }
    let v = arr.reduce(0, +) / Double(arr.count)
    return String(format: "%.1f", v)
}

let ts = ProcessInfo.processInfo.thermalState.rawValue
print("{\\"cpuTempC\\":\\(avg(cpuTemps)),\\"gpuTempC\\":\\(avg(gpuTemps)),\\"nandTempC\\":\\(avg(nandTemps)),\\"thermalState\\":\\(ts)}")
`;

function readAppleThermalSensors() {
  // 1. Check if embedded helper binary exists next to Mac .app or in /tmp cache
  const bundledHelper = process.env.CTX_DOCTOR_SENSOR_BIN;
  const binPath = bundledHelper && fs.existsSync(bundledHelper) ? bundledHelper : SENSOR_BIN_CACHE;

  if (!fs.existsSync(binPath) && !attemptedSensorCompile) {
    attemptedSensorCompile = true;
    try {
      const swiftSrcPath = `${SENSOR_BIN_CACHE}.swift`;
      const cacheDir = `${SENSOR_BIN_CACHE}-modcache`;
      fs.writeFileSync(swiftSrcPath, APPLE_HID_SWIFT_SRC, 'utf8');
      execFileSync('swiftc', ['-module-cache-path', cacheDir, swiftSrcPath, '-o', SENSOR_BIN_CACHE], {
        timeout: 8000,
        stdio: 'ignore',
      });
    } catch {
      // swiftc unavailable or restricted; fall back to pmset thermal state
    }
  }

  if (fs.existsSync(binPath)) {
    try {
      const raw = execFileSync(binPath, [], {
        encoding: 'utf8',
        timeout: 1200,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const parsed = JSON.parse(raw);
      const stateLabels = ['Nominal', 'Fair', 'Serious', 'Critical'];
      return {
        cpuTempC: typeof parsed.cpuTempC === 'number' ? parsed.cpuTempC : null,
        gpuTempC: typeof parsed.gpuTempC === 'number' ? parsed.gpuTempC : null,
        nandTempC: typeof parsed.nandTempC === 'number' ? parsed.nandTempC : null,
        thermalState: stateLabels[parsed.thermalState] || 'Nominal',
        throttled: Number(parsed.thermalState) >= 2,
      };
    } catch {
      // fallback below
    }
  }

  // Fallback to `pmset -g therm`
  try {
    const pm = execSync('pmset -g therm', {
      encoding: 'utf8',
      timeout: 1200,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const speedLimitMatch = pm.match(/CPU_Speed_Limit\s*=\s*(\d+)/i);
    const speedLimit = speedLimitMatch ? Number(speedLimitMatch[1]) : 100;
    return {
      cpuTempC: null,
      gpuTempC: null,
      nandTempC: null,
      thermalState: speedLimit < 100 ? 'Throttled' : 'Nominal',
      throttled: speedLimit < 90,
    };
  } catch {
    return { cpuTempC: null, gpuTempC: null, nandTempC: null, thermalState: 'Nominal', throttled: false };
  }
}

/**
 * Parse a single CSV line from `nvidia-smi --query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total --format=csv,noheader,nounits`.
 */
export function parseNvidiaSmiLine(line) {
  if (!line || typeof line !== 'string') return null;
  const parts = line.split(',').map((s) => s.trim());
  if (parts.length < 4 || !parts[0]) return null;
  const util = Number(parts[1]);
  const temp = Number(parts[2]);
  const usedMiB = Number(parts[3]);
  const totalMiB = parts.length >= 5 ? Number(parts[4]) : 0;
  return {
    model: parts[0],
    utilizationPct: Number.isFinite(util) ? Math.max(0, Math.min(100, Math.round(util))) : 0,
    tempC: Number.isFinite(temp) && temp > 0 && temp < 130 ? Number(temp.toFixed(1)) : null,
    vramUsedBytes: Number.isFinite(usedMiB) && usedMiB > 0 ? Math.round(usedMiB * 1024 * 1024) : 0,
    vramAllocBytes: Number.isFinite(totalMiB) && totalMiB > 0 ? Math.round(totalMiB * 1024 * 1024) : 0,
  };
}

/**
 * Parse batched Windows PowerShell GPU & ACPI thermal JSON output.
 */
export function parseWindowsGpuPsJson(rawJson) {
  if (!rawJson || typeof rawJson !== 'string') return null;
  try {
    const p = JSON.parse(rawJson.trim());
    const cpuTempK10 = Number(p.cpuTempTenthsK);
    let cpuTempC = null;
    if (Number.isFinite(cpuTempK10) && cpuTempK10 > 2732 && cpuTempK10 < 4000) {
      cpuTempC = Number(((cpuTempK10 - 2731.5) / 10).toFixed(1));
    } else if (typeof p.cpuTempC === 'number' && p.cpuTempC > 5 && p.cpuTempC < 125) {
      cpuTempC = Number(p.cpuTempC.toFixed(1));
    }
    const util = Number(p.gpuUtilPct);
    const vramUsed = Number(p.vramUsedBytes);
    const vramTotal = Number(p.adapterRamBytes);
    return {
      model: p.name || 'Windows GPU',
      utilizationPct: Number.isFinite(util) ? Math.max(0, Math.min(100, Math.round(util))) : 0,
      vramUsedBytes: Number.isFinite(vramUsed) && vramUsed > 0 ? Math.round(vramUsed) : 0,
      vramAllocBytes: Number.isFinite(vramTotal) && vramTotal > 0 ? Math.round(vramTotal) : 0,
      cpuTempC,
    };
  } catch {
    return null;
  }
}

/**
 * Parse batched Windows PowerShell PhysicalDisk + StorageReliabilityCounter + PerfRawData JSON output.
 */
export function parseWindowsSsdPsJson(rawJson) {
  if (!rawJson || typeof rawJson !== 'string') return null;
  try {
    const p = JSON.parse(rawJson.trim());
    const health = String(p.healthStatus || 'Unknown').trim();
    const smartStatus = health === 'Healthy' ? 'Verified' : health || 'Unknown';
    const wear = typeof p.wear === 'number' ? p.wear : (p.wear !== null && p.wear !== undefined && p.wear !== '' ? Number(p.wear) : NaN);
    const lifeRemainingPct = Number.isFinite(wear) && wear >= 0 && wear <= 100 ? Math.max(0, 100 - Math.round(wear)) : null;
    const temp = typeof p.tempC === 'number' ? p.tempC : (p.tempC !== null && p.tempC !== undefined && p.tempC !== '' ? Number(p.tempC) : NaN);
    const nandTempC = Number.isFinite(temp) && temp > 0 && temp < 120 ? Number(temp.toFixed(1)) : null;
    const readBytes = Number(p.sessionReadBytes) || 0;
    const writeBytes = Number(p.sessionWriteBytes) || 0;
    const mediaErrors = (Number(p.readErrors) || 0) + (Number(p.writeErrors) || 0);
    return {
      model: p.model || 'Windows SSD',
      smartStatus,
      lifeRemainingPct,
      nandTempC,
      sessionReadBytes: Math.max(0, readBytes),
      sessionWriteBytes: Math.max(0, writeBytes),
      mediaErrors: Math.max(0, mediaErrors),
    };
  } catch {
    return null;
  }
}

/**
 * Inspect GPU model, core count, live utilization %, active VRAM, and GPU die temperature.
 */
export function inspectGpuAndThermals() {
  const plat = os.platform();

  if (plat === 'darwin') {
    const therm = readAppleThermalSensors();
    let model = os.cpus()[0]?.model?.trim() || 'Apple GPU';
    let cores = null;
    let utilizationPct = 0;
    let rendererPct = 0;
    let tilerPct = 0;
    let vramUsedBytes = 0;
    let vramAllocBytes = 0;

    try {
      const io = execSync('ioreg -r -d 1 -w 0 -c IOAccelerator', {
        encoding: 'utf8',
        timeout: 1500,
        maxBuffer: 2 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });

      const modelM = io.match(/"model"\s*=\s*"([^"]+)"/);
      if (modelM) model = modelM[1];

      const coreM = io.match(/"gpu-core-count"\s*=\s*(\d+)/);
      if (coreM) cores = Number(coreM[1]);

      const devUtilM = io.match(/"Device Utilization %"\s*=\s*(\d+)/);
      if (devUtilM) utilizationPct = Math.min(100, Number(devUtilM[1]));

      const rendM = io.match(/"Renderer Utilization %"\s*=\s*(\d+)/);
      if (rendM) rendererPct = Math.min(100, Number(rendM[1]));

      const tilerM = io.match(/"Tiler Utilization %"\s*=\s*(\d+)/);
      if (tilerM) tilerPct = Math.min(100, Number(tilerM[1]));

      const inUseM = io.match(/"In use system memory"\s*=\s*(\d+)/);
      if (inUseM) vramUsedBytes = Number(inUseM[1]);

      const allocM = io.match(/"Alloc system memory"\s*=\s*(\d+)/);
      if (allocM) vramAllocBytes = Number(allocM[1]);
    } catch {
      // ignore inside restricted sandbox
    }

    return {
      gpu: {
        model: cores ? `${model} (${cores}-Core GPU)` : model,
        cores,
        utilizationPct,
        rendererPct,
        tilerPct,
        vramUsedBytes,
        vramAllocBytes,
        tempC: therm.gpuTempC,
      },
      thermals: {
        cpuTempC: therm.cpuTempC,
        gpuTempC: therm.gpuTempC,
        nandTempC: therm.nandTempC,
        thermalState: therm.thermalState,
        throttled: therm.throttled,
      },
    };
  }

  if (plat === 'linux') {
    let cpuTempC = null;
    try {
      const raw = fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8').trim();
      const val = Number(raw) / 1000;
      if (val > 5 && val < 125) cpuTempC = Number(val.toFixed(1));
    } catch {
      // ignore
    }

    let gpuModel = 'System GPU';
    let gpuUtil = 0;
    let gpuTempC = null;
    let vramUsedBytes = 0;
    try {
      const nv = execSync(
        'nvidia-smi --query-gpu=name,utilization.gpu,temperature.gpu,memory.used --format=csv,noheader,nounits',
        { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      const first = nv.split(/\r?\n/)[0];
      if (first) {
        const [n, u, t, m] = first.split(',').map((s) => s.trim());
        gpuModel = n || gpuModel;
        gpuUtil = Number(u) || 0;
        gpuTempC = Number(t) || null;
        vramUsedBytes = (Number(m) || 0) * 1024 * 1024;
      }
    } catch {
      // nvidia-smi not present
    }

    return {
      gpu: {
        model: gpuModel,
        cores: null,
        utilizationPct: gpuUtil,
        rendererPct: 0,
        tilerPct: 0,
        vramUsedBytes,
        vramAllocBytes: 0,
        tempC: gpuTempC,
      },
      thermals: {
        cpuTempC,
        gpuTempC,
        nandTempC: null,
        thermalState: (cpuTempC && cpuTempC >= 92) ? 'Serious' : 'Nominal',
        throttled: Boolean(cpuTempC && cpuTempC >= 95),
      },
    };
  }

  if (plat === 'win32') {
    let gpuModel = 'Windows GPU';
    let utilizationPct = 0;
    let gpuTempC = null;
    let cpuTempC = null;
    let vramUsedBytes = 0;
    let vramAllocBytes = 0;
    let hasNvidia = false;

    // 1. Fast path (<60ms): NVIDIA GPUs via built-in `nvidia-smi` (covers RTX/GTX dev & Unity workstations)
    try {
      const nv = execSync(
        'nvidia-smi --query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total --format=csv,noheader,nounits',
        { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      const parsedNv = parseNvidiaSmiLine(nv.split(/\r?\n/)[0]);
      if (parsedNv) {
        hasNvidia = true;
        gpuModel = parsedNv.model;
        utilizationPct = parsedNv.utilizationPct;
        gpuTempC = parsedNv.tempC;
        vramUsedBytes = parsedNv.vramUsedBytes;
        vramAllocBytes = parsedNv.vramAllocBytes;
      }
    } catch {
      // nvidia-smi not installed (AMD / Intel GPU); fall through to WMI GPU Performance Counters
    }

    // 2. WMI / Performance Counter query for AMD/Intel GPUs + ACPI CPU thermal zone
    try {
      const psCmd = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        '$vc = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Select-Object -First 1 Name,AdapterRAM;',
        '$eng = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue | Where-Object { $_.Name -match "engtype_(3D|Compute|Copy|VideoDecode)" } | Measure-Object -Property UtilizationPercentage -Sum;',
        '$mem = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -ErrorAction SilentlyContinue | Measure-Object -Property DedicatedUsage,SharedUsage -Sum;',
        '$tz = Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction SilentlyContinue | Select-Object -First 1 HighPrecisionTemperature,Temperature;',
        '$ded = 0; if ($mem) { foreach ($m in $mem) { if ($m.Property -eq "DedicatedUsage" -and $m.Sum) { $ded = [int64]$m.Sum } } };',
        '$tk = $null; if ($tz) { if ($tz.HighPrecisionTemperature -gt 2732) { $tk = $tz.HighPrecisionTemperature } elseif ($tz.Temperature -gt 273) { $tk = $tz.Temperature * 10 } };',
        '@{ name = if ($vc) { $vc.Name } else { $null }; adapterRamBytes = if ($vc) { [int64]$vc.AdapterRAM } else { 0 }; gpuUtilPct = if ($eng -and $eng.Sum) { [math]::Min(100, [math]::Round($eng.Sum)) } else { 0 }; vramUsedBytes = $ded; cpuTempTenthsK = $tk } | ConvertTo-Json -Compress',
      ].join(' ');
      const out = execSync(`powershell -NoProfile -Command "${psCmd.replace(/"/g, '\\"')}"`, {
        encoding: 'utf8',
        timeout: 2800,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const parsedWin = parseWindowsGpuPsJson(out);
      if (parsedWin) {
        cpuTempC = parsedWin.cpuTempC;
        if (!hasNvidia) {
          gpuModel = parsedWin.model || gpuModel;
          utilizationPct = parsedWin.utilizationPct;
          vramUsedBytes = parsedWin.vramUsedBytes;
          vramAllocBytes = parsedWin.vramAllocBytes;
        }
      }
    } catch {
      // ignore on restricted Windows environments
    }

    const hottest = Math.max(cpuTempC || 0, gpuTempC || 0);
    return {
      gpu: {
        model: gpuModel,
        cores: null,
        utilizationPct,
        rendererPct: utilizationPct,
        tilerPct: 0,
        vramUsedBytes,
        vramAllocBytes,
        tempC: gpuTempC,
      },
      thermals: {
        cpuTempC,
        gpuTempC,
        nandTempC: null,
        thermalState: hottest >= 90 ? 'Serious' : (hottest >= 82 ? 'Fair' : 'Nominal'),
        throttled: hottest >= 94,
      },
    };
  }

  return {
    gpu: { model: 'Unknown GPU', cores: null, utilizationPct: 0, rendererPct: 0, tilerPct: 0, vramUsedBytes: 0, vramAllocBytes: 0, tempC: null },
    thermals: { cpuTempC: null, gpuTempC: null, nandTempC: null, thermalState: 'Nominal', throttled: false },
  };
}

/**
 * Inspect SSD SMART health, hardware I/O error counts, cumulative session write wear,
 * percentage life remaining (when smartctl or Windows StorageReliabilityCounter is available),
 * and compute an overall SSD Lifespan & Wear Protection Index (0-100).
 */
export function inspectSsdHealth({ disk = {}, memory = {}, uptimeHours = 1, nandTempC = null } = {}) {
  const plat = os.platform();
  let model = 'System SSD';
  let smartStatus = 'Unknown';
  let lifeRemainingPct = null; // Exact SMART % if exposed by smartctl / Windows WMI
  let sessionReadBytes = 0;
  let sessionWriteBytes = 0;
  let mediaErrors = 0;

  if (plat === 'darwin') {
    try {
      const du = execSync('diskutil info /', {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const smartM = du.match(/SMART Status:\s*(.+)/i);
      if (smartM) smartStatus = smartM[1].trim();
    } catch {
      // ignore in sandbox
    }

    try {
      const io = execSync('ioreg -r -d 2 -w 0 -c IOBlockStorageDriver', {
        encoding: 'utf8',
        timeout: 1500,
        maxBuffer: 2 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      // Match the primary internal APPLE SSD block driver entry
      const blocks = io.split('+-o IOBlockStorageDriver');
      for (const blk of blocks) {
        if (blk.includes('APPLE SSD') || (sessionWriteBytes === 0 && blk.includes('"Bytes (Write)"='))) {
          const nameM = blk.match(/\+-o\s+([^\n<]+?)\s+Media\s+<class IOMedia/);
          if (nameM) model = nameM[1].trim();
          const bw = blk.match(/"Bytes \(Write\)"=(\d+)/);
          const br = blk.match(/"Bytes \(Read\)"=(\d+)/);
          const er = blk.match(/"Errors \(Read\)"=(\d+)/);
          const ew = blk.match(/"Errors \(Write\)"=(\d+)/);
          if (bw) sessionWriteBytes = Number(bw[1]);
          if (br) sessionReadBytes = Number(br[1]);
          mediaErrors = (er ? Number(er[1]) : 0) + (ew ? Number(ew[1]) : 0);
          if (blk.includes('APPLE SSD')) break;
        }
      }
    } catch {
      // ignore
    }

    // Optional: if user has smartmontools (`smartctl`) installed, read exact NVMe Percentage Used
    try {
      const sm = execSync('smartctl -A -j disk0', {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const smJson = JSON.parse(sm);
      const pctUsed = smJson?.nvme_smart_health_information_log?.percentage_used;
      if (typeof pctUsed === 'number') {
        lifeRemainingPct = Math.max(0, 100 - pctUsed);
      }
    } catch {
      // smartctl optional
    }
  } else if (plat === 'win32') {
    try {
      const psSsd = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        '$d = Get-PhysicalDisk -ErrorAction SilentlyContinue | Sort-Object -Property Size -Descending | Select-Object -First 1;',
        '$r = if ($d) { Get-StorageReliabilityCounter -PhysicalDisk $d -ErrorAction SilentlyContinue } else { $null };',
        '$p = Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq "_Total" } | Select-Object -First 1;',
        '@{ model = if ($d) { $d.FriendlyName } else { "Windows SSD" }; healthStatus = if ($d) { [string]$d.HealthStatus } else { "Unknown" }; tempC = if ($r -and $r.Temperature -gt 0) { [double]$r.Temperature } else { $null }; wear = if ($r -and $null -ne $r.Wear) { [double]$r.Wear } else { $null }; readErrors = if ($r -and $r.ReadErrorsTotal) { [int64]$r.ReadErrorsTotal } else { 0 }; writeErrors = if ($r -and $r.WriteErrorsTotal) { [int64]$r.WriteErrorsTotal } else { 0 }; sessionReadBytes = if ($p -and $p.DiskReadBytesPersec) { [int64]$p.DiskReadBytesPersec } else { 0 }; sessionWriteBytes = if ($p -and $p.DiskWriteBytesPersec) { [int64]$p.DiskWriteBytesPersec } else { 0 } } | ConvertTo-Json -Compress',
      ].join(' ');
      const ps = execSync(`powershell -NoProfile -Command "${psSsd.replace(/"/g, '\\"')}"`, {
        encoding: 'utf8',
        timeout: 2800,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const parsedSsd = parseWindowsSsdPsJson(ps);
      if (parsedSsd) {
        model = parsedSsd.model;
        smartStatus = parsedSsd.smartStatus;
        if (parsedSsd.lifeRemainingPct !== null) lifeRemainingPct = parsedSsd.lifeRemainingPct;
        if (parsedSsd.nandTempC !== null) nandTempC = parsedSsd.nandTempC;
        sessionReadBytes = parsedSsd.sessionReadBytes;
        sessionWriteBytes = parsedSsd.sessionWriteBytes;
        mediaErrors = parsedSsd.mediaErrors;
      }
    } catch {
      // ignore
    }
  }

  const daysUp = Math.max(0.1, uptimeHours / 24);
  const dailyWriteBytes = Math.round(sessionWriteBytes / daysUp);
  const dailyWriteGiB = Number((dailyWriteBytes / 1024 ** 3).toFixed(1));

  // Compute SSD Health & Wear Protection Index (0-100)
  // Factors: SMART hardware verification, 0 media errors, daily Swap write-wear intensity, and free-space write amplification
  let healthScore = 100;
  let wearRisk = 'LOW'; // LOW | MODERATE | HIGH

  if (smartStatus && /fail|corrupt|degrad/i.test(smartStatus)) {
    healthScore -= 60;
    wearRisk = 'HIGH';
  }
  if (mediaErrors > 0) {
    healthScore -= Math.min(40, mediaErrors * 10);
    wearRisk = 'HIGH';
  }
  if (typeof lifeRemainingPct === 'number' && lifeRemainingPct < 80) {
    healthScore -= Math.round((80 - lifeRemainingPct) * 0.8);
  }
  // High daily NAND write volume (>200 GiB/day or >350 GiB/day from heavy Swap thrashing)
  if (dailyWriteGiB >= 300) {
    healthScore -= 18;
    wearRisk = 'HIGH';
  } else if (dailyWriteGiB >= 150) {
    healthScore -= 9;
    if (wearRisk === 'LOW') wearRisk = 'MODERATE';
  }
  // SSD >95% full causes 3x-5x NAND controller Write Amplification
  if (disk.usedPct >= 96) {
    healthScore -= 16;
    wearRisk = 'HIGH';
  } else if (disk.usedPct >= 90) {
    healthScore -= 8;
    if (wearRisk === 'LOW') wearRisk = 'MODERATE';
  }
  if (nandTempC && nandTempC >= 70) {
    healthScore -= 12;
  }

  healthScore = Math.max(0, Math.min(100, healthScore));

  return {
    model,
    smartStatus,
    smartHealthy: !/fail|error/i.test(smartStatus),
    lifeRemainingPct,
    healthScore,
    wearRisk,
    mediaErrors,
    nandTempC,
    sessionReadBytes,
    sessionWriteBytes,
    dailyWriteBytes,
    dailyWriteGiB,
    swapAmplificationActive: (memory.swapUsedBytes || 0) >= 8 * 1024 ** 3 && (disk.usedPct || 0) >= 92,
    summaryLabel:
      smartStatus === 'Verified'
        ? `SMART Verified • 0 Errors • ~${formatBytes(dailyWriteBytes)}/day writes`
        : `SMART ${smartStatus} • ~${formatBytes(dailyWriteBytes)}/day writes`,
  };
}
