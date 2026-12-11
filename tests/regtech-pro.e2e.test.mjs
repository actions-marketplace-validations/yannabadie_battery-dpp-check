import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const ENTRY = path.join(REPO_ROOT, "src", "validate.mjs");
const E2E_HMAC_SECRET = "placeholder_e2e_hmac_secret_battery_dpp";

function signTestKey(sid = "cs_test_battery001") {
  const now = Math.floor(Date.now() / 1000);
  const payload = { v: 1, sid, plan: "pack500", cap: 500, act: "all", iat: now - 10, exp: now + 3600 };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sigB64 = crypto
    .createHmac("sha256", E2E_HMAC_SECRET)
    .update(`regtech_live.${payloadB64}`)
    .digest("base64url");
  return `regtech_live_${payloadB64}.${sigB64}`;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function startMockWorker3() {
  const validKey = signTestKey();
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? JSON.parse(rawBody) : {};
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || "", body });

      if (req.url === "/v1/regtech/certify" && req.method === "POST") {
        if (req.headers.authorization !== `Bearer ${validKey}`) {
          res.writeHead(402, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "payment_required",
              checkout_url: `http://127.0.0.1:${server.address().port}/v1/regtech/buy?action=battery-dpp-check&source=ci_402`,
            })
          );
          return;
        }
        const issuedAt = new Date().toISOString();
        const canonicalBody = JSON.stringify({
          action: body.action,
          issuedAt,
          findingsCount: (body.findings || []).length,
        });
        const payloadSha256 = crypto.createHash("sha256").update(canonicalBody).digest("hex");
        const signature = crypto.createHmac("sha256", E2E_HMAC_SECRET).update(canonicalBody).digest("hex");
        const certificate = {
          verified: true,
          certificateId: `cert_${payloadSha256.slice(0, 16)}`,
          action: body.action,
          issuedAt,
          payloadSha256,
          signatureAlgorithm: "HMAC-SHA256",
          signature,
          signaturePreview: `${signature.slice(0, 16)}...`,
          plan: "pack500",
          cap: 500,
          enrichmentSummary: "Deterministic EU regulatory rules verified",
          findings: body.findings || [],
        };
        const sarif = {
          $schema: "https://json.schemastore.org/sarif-2.1.0.json",
          version: "2.1.0",
          runs: [
            {
              tool: { driver: { name: body.action, version: body.toolVersion || "1.1.0" } },
              results: (body.findings || []).map((f) => ({
                ruleId: f.ruleId || "regtech-rule",
                level: "error",
                message: { text: f.message || "Gap" },
              })),
            },
          ],
        };
        const printableHtml = `<!doctype html><html><body><h1>${escapeHtml(certificate.certificateId)}</h1><p>${escapeHtml(payloadSha256)}</p></body></html>`;
        res.writeHead(200, { "Content-Type": "application/json", "X-RegTech-Cert-SHA256": payloadSha256 });
        res.end(JSON.stringify({ certificate, sarif, printableHtml }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}`, validKey, requests });
    });
  });
}

function parseGithubOutputs(filePath) {
  const out = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return out;
}

test("E2E battery-dpp-check v1.1.0: (1) free MIT mode, (2) certified mode with SARIF/JSON/HTML, (3) non-blocking HTTP 402 fallback", async () => {
  const mock = await startMockWorker3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "battery-dpp-e2e-"));

  try {
    const brokenFixture = path.join(tmpDir, "broken.jsonld");
    fs.writeFileSync(
      brokenFixture,
      JSON.stringify({ batteryCategory: "portable", manufacturer: { name: "Demo" } }, null, 2)
    );

    // (1) Free MIT mode without api-key
    const out1 = path.join(tmpDir, "out1.txt");
    const sum1 = path.join(tmpDir, "sum1.md");
    const rep1 = path.join(tmpDir, "run1", "dpp-report.json");
    fs.writeFileSync(out1, "");
    fs.writeFileSync(sum1, "");

    const res1 = await runCli(
      [ENTRY, brokenFixture, "--report", rep1, "--no-fail", "--api-endpoint", mock.baseUrl],
      { ...process.env, GITHUB_OUTPUT: out1, GITHUB_STEP_SUMMARY: sum1 }
    );
    assert.equal(res1.status, 0);
    assert.equal(mock.requests.length, 0, "Free mode must make 0 calls to Worker #3");
    assert.ok(fs.existsSync(rep1));
    const parsedOut1 = parseGithubOutputs(out1);
    assert.equal(parsedOut1["audit-sha256"], "");
    assert.equal(parsedOut1["sarif-path"], "");
    assert.ok(Number(parsedOut1["fail-count"]) >= 1);
    const sum1Text = fs.readFileSync(sum1, "utf8");
    assert.ok(sum1Text.includes("Top 3 Critical Compliance Gaps (Free MIT Mode)"));
    assert.ok(sum1Text.includes("/v1/regtech/buy?action=battery-dpp-check&source=step_summary"));
    assert.equal(sum1Text.toLowerCase().includes("live multi-registry enrichment"), false);
    assert.equal(sum1Text.toLowerCase().includes("live osv.dev"), false);
    assert.ok(res1.stdout.includes("::error file=broken.jsonld,line=1::[battery-dpp-check]"));
    assert.ok(res1.stdout.includes("::notice::[battery-dpp-check]"));
    assert.equal(res1.stdout.toLowerCase().includes("live enrichment"), false);

    // (2) Certified mode with valid regtech_live_... key
    const out2 = path.join(tmpDir, "out2.txt");
    const sum2 = path.join(tmpDir, "sum2.md");
    const rep2 = path.join(tmpDir, "run2", "dpp-report.json");
    const sarif2 = path.join(tmpDir, "run2", "battery.sarif");
    fs.writeFileSync(out2, "");
    fs.writeFileSync(sum2, "");

    const res2 = await runCli(
      [
        ENTRY,
        brokenFixture,
        "--report",
        rep2,
        "--no-fail",
        "--api-key",
        mock.validKey,
        "--sarif",
        sarif2,
        "--api-endpoint",
        mock.baseUrl,
      ],
      { ...process.env, GITHUB_OUTPUT: out2, GITHUB_STEP_SUMMARY: sum2 }
    );
    assert.equal(res2.status, 0);
    assert.equal(mock.requests.length, 1);
    assert.ok(fs.existsSync(sarif2));
    const certJson2 = path.join(tmpDir, "run2", "battery-dpp-check-certified-audit.json");
    const certHtml2 = path.join(tmpDir, "run2", "battery-dpp-check-certified-audit.html");
    assert.ok(fs.existsSync(certJson2));
    assert.ok(fs.existsSync(certHtml2));

    const sarifObj = JSON.parse(fs.readFileSync(sarif2, "utf8"));
    assert.equal(sarifObj.version, "2.1.0");
    assert.equal(sarifObj.runs[0].tool.driver.name, "battery-dpp-check");
    assert.ok(sarifObj.runs[0].results.length > 3);

    const parsedOut2 = parseGithubOutputs(out2);
    assert.match(parsedOut2["audit-sha256"], /^[a-f0-9]{64}$/);
    assert.equal(parsedOut2["sarif-path"], sarif2);
    const sum2Text = fs.readFileSync(sum2, "utf8");
    assert.ok(sum2Text.includes("Certified Audit Attestation (RegTech Pro"));
    assert.ok(sum2Text.includes(parsedOut2["audit-sha256"]));

    // (3) Non-blocking HTTP 402 fallback on invalid key
    const out3 = path.join(tmpDir, "out3.txt");
    const sum3 = path.join(tmpDir, "sum3.md");
    const rep3 = path.join(tmpDir, "run3", "dpp-report.json");
    const sarif3 = path.join(tmpDir, "run3", "battery.sarif");
    fs.writeFileSync(out3, "");
    fs.writeFileSync(sum3, "");

    const res3 = await runCli(
      [
        ENTRY,
        brokenFixture,
        "--report",
        rep3,
        "--no-fail",
        "--api-key",
        "regtech_live_invalid.signature",
        "--sarif",
        sarif3,
        "--api-endpoint",
        mock.baseUrl,
      ],
      { ...process.env, GITHUB_OUTPUT: out3, GITHUB_STEP_SUMMARY: sum3 }
    );
    assert.equal(res3.status, 0, "HTTP 402 fallback must remain non-blocking");
    assert.ok(fs.existsSync(rep3));
    assert.equal(fs.existsSync(sarif3), false);
    assert.ok(res3.stdout.includes("HTTP 402"));
    const parsedOut3 = parseGithubOutputs(out3);
    assert.equal(parsedOut3["audit-sha256"], "");
    assert.equal(parsedOut3["sarif-path"], "");
  } finally {
    await new Promise((r) => mock.server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
