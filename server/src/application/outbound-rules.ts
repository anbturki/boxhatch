import { isIP } from "node:net";

const DEFAULT_PORTS = [80, 443];
const MAX_PORT = 65_535;
const HOST_RULE =
  /^(\*\.)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)(?::(\d{1,5}))?$/;

interface HostRule {
  readonly isWildcard: boolean;
  readonly name: string;
  readonly ports: readonly number[];
}

/** `null` for a rule that is not a host name. An address never is one: its last label is a number. */
function hostRuleOf(text: string): HostRule | null {
  const match = HOST_RULE.exec(text);
  const [, wildcard, name, port] = match ?? [];
  if (name === undefined) return null;
  const ports = port === undefined ? DEFAULT_PORTS : [Number(port)];
  const isPort = ports.every((one) => one >= 1 && one <= MAX_PORT);
  return isPort ? { isWildcard: wildcard !== undefined, name, ports } : null;
}

export const isHostRule = (text: string) => hostRuleOf(text) !== null;

function matches(rule: HostRule, host: string, port: number): boolean {
  if (!rule.ports.includes(port)) return false;
  return rule.isWildcard ? host.endsWith(`.${rule.name}`) : host === rule.name;
}

export function isHostAllowed(
  rules: readonly string[],
  host: string,
  port: number,
): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (isIP(name) !== 0) return false;
  return rules.some((text) => {
    const rule = hostRuleOf(text);
    return rule !== null && matches(rule, name, port);
  });
}
