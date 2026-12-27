// A stand-in Clerk instance for scripts/ios-e2e.sh: serves its JWKS on PORT and writes one RS256 session token
// for user_e2e (valid two hours) to TOKEN_FILE.
import { generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";

const port = Number(process.env.PORT);
const issuer = `http://127.0.0.1:${port}`;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "e2e", alg: "RS256", use: "sig" };

const enc = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const input = `${enc({ alg: "RS256", kid: "e2e", typ: "JWT" })}.${enc({ sub: "user_e2e", iss: issuer, iat: now, exp: now + 7200, plan: "member" })}`;
writeFileSync(process.env.TOKEN_FILE, `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`);

http
  .createServer((req, res) => {
    // Stand in for a paired server that accepts the connection but never answers.
    if (req.url === "/api/inbox") return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [jwk] }));
  })
  .listen(port, "127.0.0.1", () => console.log(`clerk stub on ${issuer}`));
