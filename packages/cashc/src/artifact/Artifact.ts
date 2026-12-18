import {
  Artifact,
  ArtifactPureFunction,
  ArtifactStruct,
  ArtifactStructField,
  CompilerOptions,
  DebugInformation,
  Script,
  scriptToAsm,
  StructFieldLayout,
  StructType,
} from '@cashscript/utils';
import { version } from '../index.js';
import { Ast, FunctionDefinitionNode } from '../ast/AST.js';

export function generateArtifact(
  ast: Ast,
  script: Script,
  source: string,
  debug: DebugInformation,
  compilerOptions: CompilerOptions,
  fingerprint: string,
  pureFunctions?: ArtifactPureFunction[],
  extraStructFunctions?: readonly FunctionDefinitionNode[],
): Artifact {
  const { contract } = ast;
  if (!contract) throw new Error('Internal error: cannot generate an artifact for a source file with no contract');

  const constructorInputs = contract.parameters.map((parameter) => ({
    name: parameter.name,
    type: parameter.type.toString(),
    ...(parameter.structName ? { struct: parameter.structName } : {}),
  }));

  const abi = contract.functions.map((func) => ({
    name: func.name,
    inputs: func.parameters.map((parameter) => ({
      name: parameter.name,
      type: parameter.type.toString(),
      ...(parameter.structName ? { struct: parameter.structName } : {}),
    })),
  }));

  const activeFunctions = extraStructFunctions ? [...ast.functions, ...extraStructFunctions] : ast.functions;
  const structs = buildArtifactStructs(ast, activeFunctions);
  const bytecode = scriptToAsm(script);

  return {
    contractName: contract.name,
    constructorInputs,
    abi,
    ...(structs ? { structs } : {}),
    ...(pureFunctions && pureFunctions.length > 0 ? { pureFunctions } : {}),
    bytecode,
    source,
    fingerprint,
    debug,
    compiler: {
      name: 'cashc',
      version,
      options: compilerOptions,
    },
    updatedAt: new Date().toISOString(),
  };
}

export function buildArtifactStructs(
  ast: Ast,
  activeFunctions: readonly FunctionDefinitionNode[] = ast.functions,
  topologicalOrder: boolean = false,
): ArtifactStruct[] | undefined {
  const includedNames = new Set<string>();

  for (const struct of ast.structs) {
    if (struct.sourceFile === undefined) {
      includedNames.add(struct.name);
    }
  }

  for (const name of ast.contract?.referencedStructs ?? []) {
    includedNames.add(name);
  }

  for (const func of activeFunctions) {
    for (const name of func.referencedStructs ?? []) {
      includedNames.add(name);
    }
  }

  // Transitively include nested structs referenced as field types of any included struct
  const structByName = new Map(ast.structs.map((struct) => [struct.name, struct]));
  const queue = [...includedNames];
  while (queue.length > 0) {
    const currentName = queue.pop()!;
    const structNode = structByName.get(currentName);
    if (!structNode?.structType) continue;

    for (const field of structNode.structType.fields) {
      if (field.type instanceof StructType && !includedNames.has(field.type.name)) {
        includedNames.add(field.type.name);
        queue.push(field.type.name);
      }
    }
  }

  const includedStructs = ast.structs.filter((struct) => includedNames.has(struct.name));
  if (includedStructs.length === 0) return undefined;

  let orderedStructs = includedStructs;
  if (topologicalOrder) {
    // Export structs in topological order (nested dependencies before dependents, preserving source order on ties)
    const includedMap = new Map(includedStructs.map((struct) => [struct.name, struct]));
    orderedStructs = [];
    const visited = new Set<string>();
    const visitStruct = (name: string): void => {
      if (visited.has(name)) return;
      visited.add(name);
      const structNode = includedMap.get(name);
      if (!structNode) return;
      for (const field of structNode.structType?.fields ?? []) {
        if (field.type instanceof StructType && includedMap.has(field.type.name)) {
          visitStruct(field.type.name);
        }
      }
      orderedStructs.push(structNode);
    };
    for (const struct of includedStructs) {
      visitStruct(struct.name);
    }
  }

  return orderedStructs.map((struct) => {
    const structType = struct.structType!;
    return {
      name: structType.name,
      fields: structType.fields.map(buildArtifactStructField),
      fixedSize: structType.fixedSize,
      hasDynamicTail: structType.hasDynamicTail,
    };
  });
}

function buildArtifactStructField(field: StructFieldLayout): ArtifactStructField {
  if (field.intWidth !== undefined) {
    const prefix = field.intUnsigned ? 'uint' : 'int';
    return {
      name: field.name,
      type: `${prefix}${field.intWidth * 8}`,
      size: field.intWidth,
      offset: field.offset,
    };
  }

  if (field.type instanceof StructType) {
    return {
      name: field.name,
      type: field.type.underlyingType.toString(),
      struct: field.type.name,
      ...(field.size !== undefined ? { size: field.size } : {}),
      offset: field.offset,
    };
  }

  return {
    name: field.name,
    type: field.type.toString(),
    ...(field.size !== undefined ? { size: field.size } : {}),
    offset: field.offset,
  };
}

// strip verbose debug info from artifact for production use
export function stripArtifact(artifact: Artifact): Omit<Artifact, 'debug'> {
  delete artifact.debug;
  return artifact;
}
