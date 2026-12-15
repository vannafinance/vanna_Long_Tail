/** What the tools that snapshot mainnet for the Rust tests share. Each `.acct` file is the owner, lamports, the executable flag, then the data. */
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { log } from "../lib/chain";

/** An upgradeable program's code, its program data account without the 45-byte header, unless `dir` has it already. */
export async function saveProgram(conn: Connection, dir: string, name: string, program: PublicKey): Promise<void> {
  const file = path.join(dir, `${name}.so.gz`);
  if (fs.existsSync(file) && !process.argv.includes("--programs")) return;
  const account = await conn.getAccountInfo(program);
  if (!account) throw new Error(`${program.toBase58()} does not exist`);
  const data = await conn.getAccountInfo(new PublicKey(account.data.subarray(4, 36)));
  if (!data) throw new Error(`${program.toBase58()} has no program data`);
  const elf = data.data.subarray(45);
  fs.writeFileSync(file, gzipSync(elf, { level: 9 }));
  log(name, `${elf.length} bytes of code`);
}

/** Replaces the accounts in `dir` with `keys`, all read at one slot. Answers that slot and its block time. */
export async function saveAccounts(conn: Connection, dir: string, keys: readonly PublicKey[]): Promise<{ slot: number; time: number }> {
  const list = [...new Set(keys.map((key) => key.toBase58()))];
  const { context, value } = await conn.getMultipleAccountsInfoAndContext(list.map((key) => new PublicKey(key)));
  for (const file of fs.readdirSync(dir)) if (file.endsWith(".acct")) fs.unlinkSync(path.join(dir, file));
  value.forEach((account, i) => {
    if (!account) throw new Error(`${list[i]} does not exist`);
    const lamports = Buffer.alloc(8);
    lamports.writeBigUInt64LE(BigInt(account.lamports));
    const blob = Buffer.concat([account.owner.toBuffer(), lamports, Buffer.from([Number(account.executable)]), account.data]);
    fs.writeFileSync(path.join(dir, `${list[i]}.acct`), blob);
  });
  log(`${list.length} accounts`, `slot ${context.slot}, ${dir}`);
  return { slot: context.slot, time: (await conn.getBlockTime(context.slot)) ?? Math.floor(Date.now() / 1000) };
}
