/**
 * A site's webhooks over the API (`/api/sites/:name/webhooks`, the `webhooks` capability), for
 * `fling webhooks` and the local MCP server. Nothing here reads a signing secret: the API gives it
 * only to a browser session, so the CLI and its tokens point owners at the settings page instead.
 */
import {
  type CreatedWebhook,
  CreatedWebhookSchema,
  type CreateWebhookRequest,
  type InstanceMetadata,
  type UpdateWebhookRequest,
  type Webhook,
  type WebhookDelivery,
  WebhookDeliveryListSchema,
  WebhookListSchema,
  WebhookSchema,
  WebhookTestResponseSchema,
} from '@fling/shared'
import { GATES, gateOn } from '@fling/shared/mcp'
import type { ApiClient } from './api.ts'

/** Whether the instance has webhooks, by its metadata; off unless it says so. */
export function webhooksEnabled(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean {
  return gateOn(GATES.webhooks, instance)
}

const webhooksPath = (name: string) => `/api/sites/${encodeURIComponent(name)}/webhooks`
const webhookPath = (name: string, id: string) => `${webhooksPath(name)}/${encodeURIComponent(id)}`

export async function listWebhooks(client: ApiClient, name: string): Promise<Webhook[]> {
  return (await client.request('GET', webhooksPath(name), { schema: WebhookListSchema })).webhooks
}

export function createWebhook(
  client: ApiClient,
  name: string,
  req: CreateWebhookRequest
): Promise<CreatedWebhook> {
  return client.request('POST', webhooksPath(name), { schema: CreatedWebhookSchema, body: req })
}

export function updateWebhook(
  client: ApiClient,
  name: string,
  id: string,
  req: UpdateWebhookRequest
): Promise<Webhook> {
  return client.request('PATCH', webhookPath(name, id), { schema: WebhookSchema, body: req })
}

export async function deleteWebhook(client: ApiClient, name: string, id: string): Promise<void> {
  await client.request('DELETE', webhookPath(name, id))
}

export function testWebhook(
  client: ApiClient,
  name: string,
  id: string
): Promise<{ eventId: string }> {
  return client.request('POST', `${webhookPath(name, id)}/test`, {
    schema: WebhookTestResponseSchema,
  })
}

export async function webhookDeliveries(
  client: ApiClient,
  name: string,
  id: string
): Promise<WebhookDelivery[]> {
  const res = await client.request('GET', `${webhookPath(name, id)}/deliveries`, {
    schema: WebhookDeliveryListSchema,
  })
  return res.deliveries
}
