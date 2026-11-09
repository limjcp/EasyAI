import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const docs = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/docs' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    order: z.number(),
    group: z.enum(['Getting started', 'API', 'Worker']),
  }),
});

/**
 * Static incident history. The collection is empty at launch, so `/status`
 * renders the honest "no incidents" state rather than inventing rows.
 */
const incidents = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/incidents' }),
  schema: z.object({
    title: z.string(),
    date: z.coerce.date(),
    status: z.enum(['investigating', 'monitoring', 'resolved']),
    summary: z.string(),
  }),
});

export const collections = { docs, incidents };
