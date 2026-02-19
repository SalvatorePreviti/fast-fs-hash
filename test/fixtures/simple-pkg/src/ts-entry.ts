export interface Config {
  name: string;
  value: number;
}

export function createConfig(name: string, value: number): Config {
  return { name, value };
}

export const DEFAULT_CONFIG: Config = { name: "default", value: 0 };

export class TypedService {
  private readonly prefix: string;
  public constructor(prefix: string) {
    this.prefix = prefix;
  }
  public format(input: string): string {
    return `${this.prefix}: ${input}`;
  }
}

export * from "./folder/ts-entry-cts.cts";
