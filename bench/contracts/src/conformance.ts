import { interfaceId } from "./abi.ts";

export interface AbiEntry {
  type: string;
  name?: string | undefined;
  inputs?: { type: string; indexed?: boolean | undefined }[] | undefined;
  outputs?: { type: string }[] | undefined;
  stateMutability?: string | undefined;
}

interface Requirement {
  signature: string;
  returns: string;
}

const fn = (signature: string, returns = ""): Requirement => ({ signature, returns });

/** Interfaces copied from the final EIP texts. */
export const INTERFACES = {
  "ERC-165": { id: "0x01ffc9a7", functions: [fn("supportsInterface(bytes4)", "bool")], events: [] },
  "ERC-721": {
    id: "0x80ac58cd",
    functions: [
      fn("balanceOf(address)", "uint256"),
      fn("ownerOf(uint256)", "address"),
      fn("safeTransferFrom(address,address,uint256,bytes)"),
      fn("safeTransferFrom(address,address,uint256)"),
      fn("transferFrom(address,address,uint256)"),
      fn("approve(address,uint256)"),
      fn("setApprovalForAll(address,bool)"),
      fn("getApproved(uint256)", "address"),
      fn("isApprovedForAll(address,address)", "bool"),
    ],
    events: [
      "Transfer(address indexed,address indexed,uint256 indexed)",
      "Approval(address indexed,address indexed,uint256 indexed)",
      "ApprovalForAll(address indexed,address indexed,bool)",
    ],
  },
  "ERC-721 metadata": {
    id: "0x5b5e139f",
    functions: [
      fn("name()", "string"),
      fn("symbol()", "string"),
      fn("tokenURI(uint256)", "string"),
    ],
    events: [],
  },
  "ERC-2981": {
    id: "0x2a55205a",
    functions: [fn("royaltyInfo(uint256,uint256)", "address,uint256")],
    events: [],
  },
} as const satisfies Record<string, { id: string; functions: Requirement[]; events: string[] }>;

export type InterfaceName = keyof typeof INTERFACES;

export interface InterfaceReport {
  interface: InterfaceName;
  id: string;
  declaredBySupportsInterface: boolean | "not_probed";
  missingFunctions: string[];
  missingEvents: string[];
  /**
   * `incomplete` when anything required is absent. Otherwise `abi_shape_only`: the ABI matches,
   * behaviour is a separate question, and this is never a certification.
   */
  verdict: "incomplete" | "abi_shape_only";
}

const types = (items: { type: string }[] | undefined): string =>
  (items ?? []).map((i) => i.type).join(",");

/** Compares a compiled ABI with each interface. A declared interface ID never affects the verdict. */
export function checkInterfaces(
  abi: AbiEntry[],
  declared: ReadonlyMap<string, boolean> = new Map(),
): InterfaceReport[] {
  const functions = new Set(
    abi
      .filter((e) => e.type === "function")
      .map((e) => `${e.name ?? ""}(${types(e.inputs)})=>${types(e.outputs)}`),
  );
  const events = new Set(
    abi
      .filter((e) => e.type === "event")
      .map(
        (e) =>
          `${e.name ?? ""}(${(e.inputs ?? [])
            .map((i) => (i.indexed === true ? `${i.type} indexed` : i.type))
            .join(",")})`,
      ),
  );
  return (Object.keys(INTERFACES) as InterfaceName[]).map((name) => {
    const spec: { id: string; functions: readonly Requirement[]; events: readonly string[] } =
      INTERFACES[name];
    if (interfaceId(spec.functions.map((f) => f.signature)) !== spec.id) {
      throw new Error(`${name}: the listed functions do not produce the interface ID`);
    }
    const missingFunctions = spec.functions
      .filter((f) => !functions.has(`${f.signature}=>${f.returns}`))
      .map((f) => f.signature);
    const missingEvents = spec.events.filter((e) => !events.has(e));
    return {
      interface: name,
      id: spec.id,
      declaredBySupportsInterface: declared.get(spec.id) ?? "not_probed",
      missingFunctions,
      missingEvents,
      verdict: missingFunctions.length + missingEvents.length > 0 ? "incomplete" : "abi_shape_only",
    };
  });
}
