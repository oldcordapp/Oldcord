// Once this gets into JS Spec and thus TS, remove the following JSON fix.
// This porposed JSON parser is being available since Node 21 even though it is not in spec yet.

interface JSONReviverContext {
  source: string;
}

type JSONReviver = (this: unknown, key: string, value: unknown, context: JSONReviverContext) => unknown;

interface JSON {
  parse(text: string, reviver?: JSONReviver): unknown;
}

interface SyntaxError {
  status: number;
}

declare global {
  var config: {
    captcha_config?: {
      secret_key: string;
    };
  };
}