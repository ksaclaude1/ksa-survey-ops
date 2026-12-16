import { makeHandler } from './handler.ts';
import type { Env } from './auth.ts';

Deno.serve(makeHandler(Deno.env.toObject() as Env, fetch));
