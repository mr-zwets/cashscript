/** Generates small random contracts with many values that can fail, are not always used, or are calculated twice */
export function generateProgram(seed: number): string {
  const random = createRandom(seed);
  const generator = new ProgramGenerator(random);
  return generator.generate();
}

type Random = (max: number) => number;

const FUNCTIONS = `
function divide(int x, int y) returns (int) { return x / y; }
function divideBoth(int x, int y) returns (int, int) { return x / y, x % y; }
function decrease(int x) returns (int) { require(x != 3); int r = x; if (x > 1) { r = x - 1; } return r; }
function sum(int x, int y) returns (int) { int s = 0; for (int i = 0; i < 2; i++) { s = s + 10 / x + y; } return s; }
`;

class ProgramGenerator {
  private nextId = 0;
  private assignable = ['a', 'b'];
  private readable: string[] = [];

  constructor(private random: Random) {}

  generate(): string {
    const statements = Array.from({ length: 3 + this.random(5) }, () => this.statement(2)).join('\n    ');
    return `${FUNCTIONS}
contract Random() {
  function spend(int a, int b, bool f, bytes q) {
    ${statements}
    require(${this.condition()} || a != 2);
  }
}`;
  }

  private statement(depth: number): string {
    const kind = this.random(depth > 0 ? 10 : 6);
    if (kind < 3) return this.definition();
    if (kind < 5) return `${this.pick(this.assignable)} = ${this.int(2)};`;
    if (kind < 6) return `require(${this.condition()} || ${this.condition()});`;
    if (kind < 7) return `if (${this.condition()}) { ${this.block(depth)} }`;
    if (kind < 8) return `if (${this.condition()}) { ${this.block(depth)} } else { ${this.block(depth)} }`;
    return this.loop(depth, kind === 8);
  }

  private definition(): string {
    const [first, second] = [this.newName(), this.newName()];
    if (this.random(4) === 0) {
      const definition = `int ${first}, int ${second} = divideBoth(${this.int(1)}, ${this.int(1)});`;
      this.assignable.push(first, second);
      return definition;
    }
    const definition = `int ${first} = ${this.int(2)};`;
    this.assignable.push(first);
    return definition;
  }

  private loop(depth: number, isDoWhile: boolean): string {
    const counter = this.newName();
    // The counter can be read inside the loop, but not assigned, so that every loop ends
    this.readable.push(counter);
    const body = this.block(depth);
    this.readable.pop();

    if (isDoWhile) return `int ${counter} = 0; do { ${body} ${counter}++; } while (${counter} < 3 && ${this.condition()});`;
    return `for (int ${counter} = 0; ${counter} < min(${this.int(0)}, 3); ${counter}++) { ${body} }`;
  }

  private block(depth: number): string {
    const outerVariables = [...this.assignable];
    const statements = Array.from({ length: 1 + this.random(3) }, () => this.statement(depth - 1)).join(' ');
    this.assignable = outerVariables;
    return statements;
  }

  private int(depth: number): string {
    if (depth === 0)
      return this.random(3) === 0 ? String(this.random(5)) : this.pick([...this.assignable, ...this.readable]);
    const operand = (): string => this.int(depth - 1);
    return this.pick([
      () => operand(),
      () => `(${operand()} ${this.pick(['+', '-', '*'])} ${operand()})`,
      () => `(10 / ${operand()})`,
      () => `(${operand()} % ${operand()})`,
      () => `${this.pick(['min', 'max', 'divide', 'sum'])}(${operand()}, ${operand()})`,
      () => `decrease(${operand()})`,
      () => `int(q.split(${this.random(4)})[0])`,
      () => `int(q.split(${operand()})[${this.random(2)}])`,
      () => `int(toPaddedBytes(${operand()}, 1))`,
    ])();
  }

  private condition(): string {
    const comparison = `${this.int(1)} ${this.pick(['==', '!=', '<', '>='])} ${this.int(1)}`;
    return this.pick(['f', '!f', comparison, comparison, `(f && ${comparison})`, `(f || ${comparison})`]);
  }

  private newName(): string {
    this.nextId += 1;
    return `v${this.nextId}`;
  }

  private pick<T>(options: T[]): T {
    return options[this.random(options.length)];
  }
}

function createRandom(seed: number): Random {
  let state = (seed * 7919 + 13) >>> 0;
  return (max) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  };
}
