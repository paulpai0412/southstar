export type PiPlannerStreamHandlers = {
  onDelta?: (text: string) => void;
};

export type PiPlannerResponseSchema = {
  name: string;
  schema: Record<string, unknown>;
};

export type PiPlannerGenerationOptions = {
  responseSchema?: PiPlannerResponseSchema;
};

export type PiPlannerClient = {
  generate(prompt: string, options?: PiPlannerGenerationOptions): Promise<string>;
  generateStream?: (
    prompt: string,
    handlers?: PiPlannerStreamHandlers,
    options?: PiPlannerGenerationOptions,
  ) => Promise<string>;
};
