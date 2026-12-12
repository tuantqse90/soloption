import { PublicKey } from "@solana/web3.js";

import { IDL } from "../idl.generated.js";

// Everything the library knows about the program's bytes comes from its IDL
// (../idl/soloption.json, bundled by scripts/bundle-idl.mjs): instruction and
// account discriminators, the order and flags of an instruction's accounts,
// and the layout of arguments and accounts (Borsh). Nothing here is written
// against the program's source, so a rebuilt program with a new IDL is picked
// up without touching this file.
//
// Names are the IDL's snake_case on the wire and camelCase in TypeScript.
// Integers of 64 bits are bigint; smaller ones are numbers.

type IdlType =
  | "bool"
  | "u8"
  | "u16"
  | "u32"
  | "u64"
  | "i64"
  | "pubkey"
  | "string"
  | { defined: { name: string } }
  | { option: IdlType }
  | { vec: IdlType };

type IdlField = { name: string; type: IdlType };
type IdlTypeDef = {
  name: string;
  type: { kind: "struct"; fields: IdlField[] } | { kind: "enum"; variants: { name: string }[] };
};
type IdlAccountMeta = { name: string; writable?: boolean; signer?: boolean; address?: string };
type IdlInstruction = { name: string; discriminator: number[]; accounts: IdlAccountMeta[]; args: IdlField[] };
export type Idl = {
  address: string;
  instructions: IdlInstruction[];
  accounts: { name: string; discriminator: number[] }[];
  events?: { name: string; discriminator: number[] }[];
  errors?: { code: number; name: string; msg?: string }[];
  types: IdlTypeDef[];
};

/** Is the program's IDL bundled? Not before the on-chain component was built. */
export function hasIdl(): boolean {
  return IDL !== null && typeof IDL === "object";
}

/** The bundled IDL. Throws, saying what to do, when the program was never built. */
export function idl(): Idl {
  if (IDL === null || typeof IDL !== "object") {
    throw new Error("The program's IDL is missing: build the on-chain component first (just build-on-chain).");
  }
  return IDL as Idl;
}

const camel = (name: string): string => name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

class Writer {
  private readonly parts: Uint8Array[] = [];

  bytes(value: Uint8Array): void {
    this.parts.push(value);
  }

  uint(value: bigint, size: number): void {
    if (value < 0n || value >= 1n << BigInt(size * 8)) throw new Error(`${value} does not fit in ${size} bytes`);
    const out = new Uint8Array(size);
    let rest = value;
    for (let i = 0; i < size; i++) {
      out[i] = Number(rest & 0xffn);
      rest >>= 8n;
    }
    this.parts.push(out);
  }

  finish(): Buffer {
    return Buffer.concat(this.parts);
  }
}

class Reader {
  private at = 0;
  constructor(private readonly data: Uint8Array) {}

  bytes(size: number): Uint8Array {
    if (this.at + size > this.data.length) throw new Error("The account data is shorter than its layout");
    const out = this.data.subarray(this.at, this.at + size);
    this.at += size;
    return out;
  }

  uint(size: number): bigint {
    const bytes = this.bytes(size);
    let value = 0n;
    for (let i = size - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!);
    return value;
  }
}

function typeDef(name: string): IdlTypeDef {
  const found = idl().types.find((t) => t.name === name);
  if (found === undefined) throw new Error(`The IDL has no type ${name}`);
  return found;
}

function writeValue(writer: Writer, type: IdlType, value: unknown, path: string): void {
  if (typeof type === "string") {
    switch (type) {
      case "bool":
        writer.uint(value ? 1n : 0n, 1);
        return;
      case "u8":
        writer.uint(BigInt(value as number), 1);
        return;
      case "u16":
        writer.uint(BigInt(value as number), 2);
        return;
      case "u32":
        writer.uint(BigInt(value as number), 4);
        return;
      case "u64":
        writer.uint(BigInt(value as bigint | number), 8);
        return;
      case "i64":
        writer.uint(BigInt.asUintN(64, BigInt(value as bigint | number)), 8);
        return;
      case "pubkey":
        writer.bytes(new PublicKey(value as PublicKey | string).toBytes());
        return;
      case "string": {
        const bytes = new TextEncoder().encode(String(value));
        writer.uint(BigInt(bytes.length), 4);
        writer.bytes(bytes);
        return;
      }
    }
  }
  if ("option" in type) {
    if (value === null || value === undefined) writer.uint(0n, 1);
    else {
      writer.uint(1n, 1);
      writeValue(writer, type.option, value, path);
    }
    return;
  }
  if ("vec" in type) {
    const items = value as unknown[];
    writer.uint(BigInt(items.length), 4);
    items.forEach((item, i) => writeValue(writer, type.vec, item, `${path}[${i}]`));
    return;
  }
  const def = typeDef(type.defined.name);
  if (def.type.kind === "enum") {
    // Unit variants only, by name in any case: "higher" is `Higher`.
    const index = def.type.variants.findIndex((v) => v.name.toLowerCase() === String(value).toLowerCase());
    if (index < 0) throw new Error(`${path}: ${String(value)} is no ${def.name}`);
    writer.uint(BigInt(index), 1);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const field of def.type.fields) {
    const key = camel(field.name);
    if (!(key in record)) throw new Error(`${path}.${key} is missing`);
    writeValue(writer, field.type, record[key], `${path}.${key}`);
  }
}

function readValue(reader: Reader, type: IdlType): unknown {
  if (typeof type === "string") {
    switch (type) {
      case "bool":
        return reader.uint(1) !== 0n;
      case "u8":
        return Number(reader.uint(1));
      case "u16":
        return Number(reader.uint(2));
      case "u32":
        return Number(reader.uint(4));
      case "u64":
        return reader.uint(8);
      case "i64":
        return BigInt.asIntN(64, reader.uint(8));
      case "pubkey":
        return new PublicKey(reader.bytes(32));
      case "string":
        return new TextDecoder().decode(reader.bytes(Number(reader.uint(4))));
    }
  }
  if ("option" in type) return reader.uint(1) === 0n ? null : readValue(reader, type.option);
  if ("vec" in type) {
    const length = Number(reader.uint(4));
    return Array.from({ length }, () => readValue(reader, type.vec));
  }
  const def = typeDef(type.defined.name);
  if (def.type.kind === "enum") {
    const variant = def.type.variants[Number(reader.uint(1))];
    if (variant === undefined) throw new Error(`Unknown ${def.name} variant`);
    return variant.name.toLowerCase();
  }
  const out: Record<string, unknown> = {};
  for (const field of def.type.fields) out[camel(field.name)] = readValue(reader, field.type);
  return out;
}

function instruction(name: string): IdlInstruction {
  const found = idl().instructions.find((i) => i.name === name);
  if (found === undefined) throw new Error(`The IDL has no instruction ${name}`);
  return found;
}

/** The data of an instruction: its discriminator, then its arguments by name. */
export function encodeInstruction(name: string, args: Record<string, unknown> = {}): Buffer {
  const ix = instruction(name);
  const writer = new Writer();
  writer.bytes(Uint8Array.from(ix.discriminator));
  for (const arg of ix.args) {
    const key = camel(arg.name);
    if (!(key in args)) throw new Error(`${name}: argument ${key} is missing`);
    writeValue(writer, arg.type, args[key], `${name}.${key}`);
  }
  return writer.finish();
}

/**
 * The accounts of an instruction, in the IDL's order with the IDL's flags.
 * `given` names them in camelCase; an account with a fixed address in the IDL
 * (a program, a sysvar) may be left out.
 */
export function instructionAccounts(
  name: string,
  given: Record<string, PublicKey>,
): { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[] {
  return instruction(name).accounts.map((meta) => {
    const pubkey = given[camel(meta.name)] ?? (meta.address ? new PublicKey(meta.address) : undefined);
    if (pubkey === undefined) throw new Error(`${name}: account ${camel(meta.name)} is missing`);
    return { pubkey, isSigner: meta.signer === true, isWritable: meta.writable === true };
  });
}

/** The 8 bytes every account of a kind starts with. */
export function accountDiscriminator(name: string): Buffer {
  const found = idl().accounts.find((a) => a.name === name);
  if (found === undefined) throw new Error(`The IDL has no account ${name}`);
  return Buffer.from(found.discriminator);
}

/** Decode an account of a kind; null when the data is not of that kind. */
export function decodeAccount<T>(name: string, data: Uint8Array): T | null {
  const tag = accountDiscriminator(name);
  if (data.length < 8 || !tag.equals(Buffer.from(data.subarray(0, 8)))) return null;
  try {
    return readValue(new Reader(data.subarray(8)), { defined: { name } }) as T;
  } catch {
    return null;
  }
}

/** The program's own error behind a code a transaction failed with, if it is one. */
export function programError(code: number): { name: string; message: string } | null {
  const found = idl().errors?.find((e) => e.code === code);
  return found ? { name: found.name, message: found.msg ?? found.name } : null;
}
