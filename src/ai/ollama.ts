/**
 * Copyright 2026 Arm Limited
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Minimal client for a local Ollama server.
 *
 * Recording data must not leave the machine by accident: the endpoint has to
 * be a loopback address unless the user explicitly allowed remote hosts in
 * their (machine-scoped) settings. A workspace cannot redirect it.
 */

export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
export const DEFAULT_OLLAMA_MODEL = 'llama3.2';
const MAX_RESPONSE_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export class OllamaError extends Error {}

/** Returns the normalized base URL or throws with a user-facing reason. */
export function validateEndpoint(raw: string, allowRemote: boolean): string {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new OllamaError(`"${raw}" is not a valid URL.`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new OllamaError('The Ollama URL must use http or https.');
    }
    if (url.username || url.password) {
        throw new OllamaError('The Ollama URL must not contain credentials.');
    }
    if (!allowRemote && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
        throw new OllamaError(
            `${url.hostname} is not a local address. Recording data is only sent to localhost unless "arm-sds.ai.allowRemoteEndpoint" is enabled in your user settings.`
        );
    }
    return url.origin;
}

export function validateModelName(model: string): string {
    const m = model.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(m)) {
        throw new OllamaError(`"${model}" is not a valid Ollama model name.`);
    }
    return m;
}

export interface GenerateOptions {
    baseUrl: string;
    model: string;
    prompt: string;
    system?: string;
    json?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
}

async function readCapped(response: Response): Promise<string> {
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) {
        throw new OllamaError('The Ollama response is too large.');
    }
    return text;
}

/** Calls POST /api/generate without streaming and returns the response text. */
export async function generate(options: GenerateOptions): Promise<string> {
    const doFetch = options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 180_000);
    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort);
    try {
        let response: Response;
        try {
            response = await doFetch(`${options.baseUrl}/api/generate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: options.model,
                    prompt: options.prompt,
                    ...(options.system ? { system: options.system } : {}),
                    ...(options.json ? { format: 'json' } : {}),
                    stream: false,
                    options: { temperature: 0 },
                }),
                signal: controller.signal,
                redirect: 'error',
            });
        } catch (err) {
            if (controller.signal.aborted) {
                throw new OllamaError(options.signal?.aborted ? 'Cancelled.' : 'Ollama did not answer in time.');
            }
            throw new OllamaError(`Cannot reach Ollama at ${options.baseUrl} (${err instanceof Error ? err.message : String(err)}). Is "ollama serve" running?`);
        }
        const text = await readCapped(response);
        if (!response.ok) {
            let detail = text.slice(0, 300);
            try { detail = String((JSON.parse(text) as { error?: unknown }).error ?? detail); } catch { /* keep raw text */ }
            if (response.status === 404 && /model/i.test(detail)) {
                throw new OllamaError(`Model "${options.model}" is not installed. Run "ollama pull ${options.model}".`);
            }
            throw new OllamaError(`Ollama returned HTTP ${response.status}: ${detail}`);
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            throw new OllamaError('Ollama returned invalid JSON.');
        }
        const out = (parsed as { response?: unknown }).response;
        if (typeof out !== 'string') {
            throw new OllamaError('Ollama returned no text.');
        }
        return out;
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
    }
}
