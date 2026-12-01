import { A2AError } from "../core/constants.mjs";

const REQUIRED_METHODS = [
  "health",
  "ensureSession",
  "startTurn",
  "steerTurn",
  "resolvePendingRequest",
  "interruptTurn",
];

export function assertWorkerDriver(driver) {
  if (!driver || typeof driver !== "object") {
    throw new A2AError("invalid_driver", "driver must be an object");
  }
  if (!driver.name || typeof driver.name !== "string") {
    throw new A2AError("invalid_driver", "driver.name must be a non-empty string");
  }
  for (const fn of REQUIRED_METHODS) {
    if (typeof driver[fn] !== "function") {
      throw new A2AError("invalid_driver", `driver "${driver.name}" missing required method ${fn}()`);
    }
  }
  if (!driver.capabilities || typeof driver.capabilities !== "object") {
    throw new A2AError("invalid_driver", `driver "${driver.name}" missing capabilities`);
  }
  return driver;
}
