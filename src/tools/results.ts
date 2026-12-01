import * as z from 'zod/v4';

export function structuredResult<Schema extends z.ZodType>(schema: Schema, value: z.output<Schema>) {
  // The locked SDK validates outputSchema at runtime; this keeps the result typed at the call site.
  const structuredContent = schema.parse(value) as Record<string, unknown>;
  return { structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }] };
}

export type InlineImage = { type: 'image'; data: string; mimeType: 'image/jpeg' | 'image/png' };

export function structuredMediaResult<Schema extends z.ZodType>(schema: Schema, value: z.output<Schema>, extraContent: InlineImage[]) {
  const structuredContent = schema.parse(value) as Record<string, unknown>;
  return { structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }, ...extraContent] };
}

export function businessError(errorCode: string, message: string, retryable = false, details?: Record<string, unknown>) {
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: JSON.stringify({ errorCode, message, retryable, ...(details ? { details } : {}) }) }],
  };
}
