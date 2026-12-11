import { MINT_SIZE, MintLayout, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { AccountInfo, PublicKey } from "@solana/web3.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMints, checkProgramIds, DEX_PROGRAMS, tokenByMint, TOKENS, WIF } from "./solana";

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

/** A cluster whose mints match the config, except for WIF's account. */
const clusterWith = (wif: AccountInfo<Buffer> | null) => ({
  getMultipleAccountsInfo: async () => TOKENS.map((t) => (t === WIF ? wif : mintAccount(t.decimals))),
});

test("every program ID matches its SDK", () => checkProgramIds());

test("a program ID that differs from its SDK is refused", () => {
  const wrong = { ...DEX_PROGRAMS[0], program: DEX_PROGRAMS[1].program };
  assert.throws(() => checkProgramIds([wrong]), /raydium amm_v4: the config has CPMMoo8L.*, its SDK has 675kPX9M/);
});

test("mints with the configured decimals pass", () => checkMints(clusterWith(mintAccount(WIF.decimals))));

test("a mint with other decimals is refused", () =>
  assert.rejects(checkMints(clusterWith(mintAccount(9))), /WIF: 9 decimals on chain, 6 in the config/));

test("a missing mint is refused", () => assert.rejects(checkMints(clusterWith(null)), /WIF: mint .* does not exist/));

test("an account that is not a token mint is refused", () =>
  assert.rejects(checkMints(clusterWith(mintAccount(WIF.decimals, PublicKey.default)))));

test("tokens are found by mint only", () => {
  assert.equal(tokenByMint(WIF.mint), WIF);
  assert.throws(() => tokenByMint(PublicKey.default), /not a configured token/);
});
