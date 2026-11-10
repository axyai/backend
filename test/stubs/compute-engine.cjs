/* Jest cannot require the ESM-only @cortex-js/compute-engine on this Node, which @axya/harness's grading loads (production Node requires it natively). This stand-in parses nothing, so in tests a typed expression is graded "unknown" and left to the model, as the harness does for anything it cannot parse. The harness's own tests (Axya/harness) check the real grading. */
class ComputeEngine {
  parse() {
    return null;
  }
}
module.exports = { ComputeEngine };
