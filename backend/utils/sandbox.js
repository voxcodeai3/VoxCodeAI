const vm = require("vm");

/**
 * Run untrusted JavaScript in an isolated V8 context.
 * The context cannot generate code from strings (no eval/Function constructor),
 * has no host objects/functions, and enforces a timeout.
 */
function runInSandbox(code, timeoutMs = 2000) {
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });

  const prelude = `
    globalThis.__voxOutput = "";
    globalThis.console = {
      log: (...args) => {
        const parts = args.map((a) => {
          try {
            return typeof a === "object" && a !== null ? JSON.stringify(a) : String(a);
          } catch (_) {
            return String(a);
          }
        });
        globalThis.__voxOutput += parts.join(" ") + "\\n";
      },
    };
  `;
  vm.runInContext(prelude, context, { timeout: 500 });

  let error = null;
  try {
    const result = vm.runInContext(String(code || ""), context, { timeout: timeoutMs });
    if (result !== undefined) {
      sandbox.__voxResult = result;
      vm.runInContext(
        `globalThis.__voxOutput += String(globalThis.__voxResult) + "\\n"`,
        context,
        { timeout: 500 }
      );
    }
  } catch (err) {
    error = err && err.message ? err.message : String(err);
  }

  let output = "";
  try {
    output = vm.runInContext("globalThis.__voxOutput", context, { timeout: 500 });
  } catch (_) {
    output = "";
  }

  return { output: typeof output === "string" ? output : String(output), error };
}

module.exports = { runInSandbox };
