import { MINT_SIZE, MintLayout, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { AccountInfo, PublicKey } from "@solana/web3.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMints, checkProgramIds, DEX_PROGRAMS, JUP, SPYX, tokenByMint, TOKENS, tokenProgramOfMint } from "./solana";

function mintAccount(decimals: number, owner = TOKEN_PROGRAM_ID): AccountInfo<Buffer> {
  const data = Buffer.alloc(MINT_SIZE);
  MintLayout.encode(
    {
      mintAuthorityOption: 0,
      mintAuthority: PublicKey.default,
      supply: 0n,
      decimals,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: PublicKey.default,
    },
    data,
  );
  return { data, owner, executable: false, lamports: 1, rentEpoch: 0 };
}

/** A cluster whose mints match the config, except for JUP's account. */
const clusterWith = (jup: AccountInfo<Buffer> | null) => ({
  getMultipleAccountsInfo: async () => TOKENS.map((t) => (t === JUP ? jup : mintAccount(t.decimals, t.tokenProgram))),
});

test("every program ID matches its SDK", () => checkProgramIds());

test("a program ID that differs from its SDK is refused", () => {
  const wrong = { ...DEX_PROGRAMS[0], program: DEX_PROGRAMS[1].program };
  assert.throws(() => checkProgramIds([wrong]), /raydium amm_v4: the config has CPMMoo8L.*, its SDK has 675kPX9M/);
});

test("mints with the configured decimals pass", () => checkMints(clusterWith(mintAccount(JUP.decimals))));

test("a mint with other decimals is refused", () =>
  assert.rejects(checkMints(clusterWith(mintAccount(9))), /JUP: 9 decimals on chain, 6 in the config/));

test("a mint of another token program than the configured one is refused", () =>
  assert.rejects(checkMints({ getMultipleAccountsInfo: async () => [mintAccount(SPYX.decimals)] }, [SPYX])));

test("each token's accounts are derived from the program that owns its mint", () => {
  assert.ok(tokenProgramOfMint(SPYX.mint).equals(TOKEN_2022_PROGRAM_ID));
  for (const mint of [JUP.mint, PublicKey.unique()]) assert.ok(tokenProgramOfMint(mint).equals(TOKEN_PROGRAM_ID));
});

test("a missing mint is refused", () => assert.rejects(checkMints(clusterWith(null)), /JUP: mint .* does not exist/));

test("an account that is not a token mint is refused", () =>
  assert.rejects(checkMints(clusterWith(mintAccount(JUP.decimals, PublicKey.default)))));

test("tokens are found by mint only", () => {
  assert.equal(tokenByMint(JUP.mint), JUP);
  assert.throws(() => tokenByMint(PublicKey.default), /not a configured token/);
});
