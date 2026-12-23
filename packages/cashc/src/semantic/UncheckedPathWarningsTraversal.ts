import {
  BlockNode,
  BranchNode,
  ContractNode,
  DoWhileNode,
  ForNode,
  FunctionCallNode,
  FunctionDefinitionNode,
  Node,
  RequireNode,
  SourceFileNode,
  TimeOpNode,
  WhileNode,
} from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';
import { CashScriptWarningListener, UncheckedPathWarning } from '../Warnings.js';

// Warns about contract functions with a path that does not pass any require statement, so that anyone can spend through it
// (e.g. an if-statement without an else, or a loop that runs zero times)
export default class UncheckedPathWarningsTraversal extends AstTraversal {
  constructor(private warningListener: CashScriptWarningListener) {
    super();
  }

  visitSourceFile(node: SourceFileNode): Node {
    node.contract = this.visitOptional(node.contract) as ContractNode | undefined;
    return node;
  }

  visitFunctionDefinition(node: FunctionDefinitionNode): Node {
    if (!everyPathHasCheck(node.body, [])) this.warningListener(new UncheckedPathWarning(node));
    return node;
  }
}

function everyPathHasCheck(node: Node, callers: FunctionDefinitionNode[]): boolean {
  const finder = new CheckFinder(callers);
  finder.visit(node);
  return finder.foundCheck;
}

// Only looks at code that always runs: both branches of an if-else need a check, and loops can run zero times
class CheckFinder extends AstTraversal {
  foundCheck = false;

  constructor(private callers: FunctionDefinitionNode[]) {
    super();
  }

  visitRequire(node: RequireNode): Node {
    this.foundCheck = true;
    return node;
  }

  visitTimeOp(node: TimeOpNode): Node {
    this.foundCheck = true;
    return node;
  }

  visitBranch(node: BranchNode): Node {
    this.visit(node.condition);
    if (node.elseBlock && this.hasCheck(node.ifBlock) && this.hasCheck(node.elseBlock)) this.foundCheck = true;
    return node;
  }

  visitWhile(node: WhileNode): Node {
    this.visit(node.condition);
    return node;
  }

  visitFor(node: ForNode): Node {
    this.visit(node.init);
    this.visit(node.condition);
    return node;
  }

  visitDoWhile(node: DoWhileNode): Node {
    this.visit(node.block);
    this.visit(node.condition);
    return node;
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    this.visitList(node.parameters);

    const definition = node.identifier.symbol?.definition;
    if (definition instanceof FunctionDefinitionNode && !this.callers.includes(definition)) {
      if (everyPathHasCheck(definition.body, [...this.callers, definition])) this.foundCheck = true;
    }

    return node;
  }

  private hasCheck(block: BlockNode | Node): boolean {
    return everyPathHasCheck(block, this.callers);
  }
}
