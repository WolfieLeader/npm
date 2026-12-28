import { $err, $ok } from "@internal/helpers";
import type { Result } from "@internal/helpers";

import { $validateKeyringInput, $validateKeyringShape } from "~/helpers/envelope.js";
import type { KeyringInput } from "~/helpers/types.js";

import { $isNodeSecretKey } from "./node-secret-key.js";
import type { NodeSecretKey } from "./node-secret-key.js";

declare const __brand: unique symbol;

export type NodeKeyring = {
  readonly platform: "node";
  readonly active: string;
  readonly keys: Readonly<Record<string, NodeSecretKey>>;
} & { readonly [__brand]: "keyring-node" };

function $hasNodeKeyringShape(x: unknown): x is NodeKeyring {
  return $validateKeyringShape(x, "node", $isNodeSecretKey);
}

export function $isNodeKeyring(x: unknown): NodeKeyring | null {
  return $hasNodeKeyringShape(x) ? x : null;
}

export function $createKeyring(input: KeyringInput<NodeSecretKey>): Result<{ result: NodeKeyring }> {
  const validated = $validateKeyringInput(input, $isNodeSecretKey, "node createKeyring");
  if (validated.error) return $err(validated.error);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- mints the brand, which has no runtime value to check
  const keyring = Object.freeze({
    platform: "node",
    active: validated.active,
    keys: validated.keys,
  }) as NodeKeyring;
  return $ok({ result: keyring });
}
