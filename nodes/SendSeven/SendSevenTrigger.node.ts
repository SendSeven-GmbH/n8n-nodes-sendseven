import type {
	IDataObject,
	IHookFunctions,
	ILoadOptionsFunctions,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes } from 'n8n-workflow';

import {
	apiErrorWithReason,
	isPrivateMailboxOwnerRequired,
	pathParam,
	privateAccessBody,
	PRIVATE_MAILBOX_OWNER_MESSAGE,
	sendSevenApiRequest,
	formatContactResponse,
	formatConversationResponse,
	formatMessageResponse,
	WEBHOOK_EVENTS,
} from './GenericFunctions';
import { verifyWebhookSignature } from './verifyWebhookSignature';

/**
 * SendSeven WhatsApp & more Node
 *
 * Webhook-based trigger node for SendSeven events.
 * Automatically subscribes/unsubscribes to webhook events.
 *
 * Events:
 * - Message Received
 * - Message Sent
 * - Conversation Created
 * - Conversation Closed
 * - Contact Created
 * - Contact Updated
 * - Ticket Created
 */
export class SendSevenTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SendSeven WhatsApp & more Trigger',
		name: 'sendSevenTrigger',
		icon: 'file:sendseven.svg',
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["event"]}}',
		description: 'Send and receive WhatsApp Business API, Instagram, Telegram, Email etc. messages in a unified API',
		defaults: {
			name: 'SendSeven WhatsApp & more Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'sendSevenApi',
				required: false,
				displayOptions: {
					show: {
						authentication: ['apiKey'],
					},
				},
			},
			{
				name: 'sendSevenOAuth2Api',
				required: false,
				displayOptions: {
					show: {
						authentication: ['oAuth2'],
					},
				},
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			// Authentication type selector
			{
				displayName: 'Authentication',
				name: 'authentication',
				type: 'options',
				options: [
					{
						name: 'API Key',
						value: 'apiKey',
					},
					{
						name: 'OAuth2',
						value: 'oAuth2',
					},
				],
				default: 'apiKey',
			},
			// Event selector
			{
				displayName: 'Event',
				name: 'event',
				type: 'options',
				noDataExpression: true,
				options: WEBHOOK_EVENTS,
				default: 'message.received',
				required: true,
				description: 'The event to listen for',
			},
			// Team Chat channel filter (client-side only - see description below)
			{
				displayName: 'Channel Filter',
				name: 'channelFilter',
				type: 'string',
				displayOptions: {
					show: {
						event: ['team_chat.message.created'],
					},
				},
				default: '',
				description:
					'Optional. Only trigger for this Team Chat channel - accepts a channel UUID or a name such as "#general" or "general". Leave empty to trigger for messages in ANY channel that has "Allow Bots" enabled. SendSeven has no server-side per-subscription channel filter, so this is applied here in the node - non-matching events are silently dropped. IMPORTANT: Team Chat direct messages never trigger this node - SendSeven only publishes a webhook for channel messages (from channels with "Allow Bots" enabled); there is no DM webhook event to subscribe to.',
			},
			// Private mailboxes (OAuth2 only: an API key can never attach one)
			{
				displayName: 'My Private Mailboxes',
				name: 'privateMailboxes',
				type: 'multiOptions',
				typeOptions: {
					loadOptionsMethod: 'getPrivateMailboxes',
				},
				displayOptions: {
					show: {
						authentication: ['oAuth2'],
					},
				},
				default: [],
				description:
					'Optional. Events of a private mailbox are never sent to a workflow unless its owner adds the mailbox here. The list shows only the private mailboxes you own. Leave empty to receive only events of non-private channels. Adding a mailbox here does not change who can see it in SendSeven. Private mailboxes need the OAuth2 credential: with an API key this option is not available. Existing workflows receive nothing from a private mailbox until its owner adds it',
			},
		],
	};

	methods = {
		loadOptions: {
			async getPrivateMailboxes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				try {
					const response = (await sendSevenApiRequest.call(this, 'GET', '/mailbox-access', {}, {
						owned_by: 'me',
						page_size: 100,
					})) as IDataObject;
					const items = (response.items as IDataObject[]) || [];
					return items.map((m) => ({ name: m.name as string, value: m.access_id as string }));
				} catch {
					// Workspaces without private mailboxes: an empty list, never a broken editor.
					return [];
				}
			},
		},
	};

	webhookMethods = {
		default: {
			/**
			 * Check if webhook exists
			 */
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const webhookUrl = this.getNodeWebhookUrl('default');
				const event = this.getNodeParameter('event') as string;

				try {
					// Fetch existing webhooks
					const response = await sendSevenApiRequest.call(this, 'GET', '/webhook-endpoints');
					const webhooks = (response as IDataObject).items as IDataObject[] || response as IDataObject[];

					// Check if webhook already exists for this URL and event
					const existingWebhook = webhooks.find((webhook) => {
						const url = webhook.url as string;
						const events = webhook.subscribed_events as string[];
						return url === webhookUrl && events?.includes(event);
					});

					if (existingWebhook) {
						// Store webhook ID for later use
						const webhookData = this.getWorkflowStaticData('node');
						webhookData.webhookId = existingWebhook.id;
						return true;
					}

					return false;
				} catch (error) {
					// A genuine 404 means the webhook-endpoints resource was not found
					// (no existing subscription) — safe to report "does not exist" so a
					// new one is created. Any other error (auth failure, API down, etc.)
					// must be surfaced; otherwise n8n proceeds to create() and registers a
					// duplicate webhook on every activation.
					const err = error as IDataObject;
					const httpCode = err.httpCode || err.statusCode;
					if (String(httpCode) === '404') {
						return false;
					}
					throw new NodeApiError(this.getNode(), error as JsonObject, {
						message: 'Failed to check existing SendSeven webhook subscriptions',
						description:
							'SendSeven could not be queried for existing webhook subscriptions. The API token may be invalid or missing the "webhooks:read" scope, or the API may be unreachable. Resolve this before activating the workflow to avoid duplicate webhook registrations.',
					});
				}
			},

			/**
			 * Create webhook subscription
			 */
			async create(this: IHookFunctions): Promise<boolean> {
				const webhookUrl = this.getNodeWebhookUrl('default');
				const event = this.getNodeParameter('event') as string;
				const workflowId = this.getWorkflow().id;

				const body: IDataObject = {
					name: `n8n Workflow ${workflowId}: ${event}`,
					url: webhookUrl,
					subscribed_events: [event],
				};

				// Only the OAuth2 credential can attach private mailboxes (owner-only).
				if (this.getNodeParameter('authentication', 'apiKey') === 'oAuth2') {
					Object.assign(body, privateAccessBody(this.getNodeParameter('privateMailboxes', [])));
				}

				try {
					const response = await sendSevenApiRequest.call(this, 'POST', '/webhook-endpoints', body);
					const responseData = response as IDataObject;

					// Store webhook ID and secret for later
					const webhookData = this.getWorkflowStaticData('node');
					webhookData.webhookId = responseData.webhook_id || responseData.id;
					webhookData.secretKey = responseData.secret_key;

					return true;
				} catch (error) {
					if (isPrivateMailboxOwnerRequired(error)) {
						throw new NodeApiError(this.getNode(), { message: PRIVATE_MAILBOX_OWNER_MESSAGE, httpCode: '422' } as JsonObject, {
							message: 'Failed to register SendSeven webhook subscription: ' + PRIVATE_MAILBOX_OWNER_MESSAGE,
						});
					}
					// Surface the real reason the subscription could not be created
					// (e.g. 403 missing `webhooks:create` scope, or the backend rejecting
					// a non-public/localhost webhook URL) instead of silently failing.
					throw apiErrorWithReason(
						this.getNode(),
						error,
						'Failed to register SendSeven webhook subscription',
						'Common causes: the API token is missing the "webhooks:create" scope, the n8n webhook URL is not publicly reachable (localhost/private URLs are rejected), or the webhook limit for this event/channel is reached.',
					);
				}
			},

			/**
			 * Delete webhook subscription
			 */
			async delete(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				const webhookId = webhookData.webhookId as string;

				if (!webhookId) {
					// No webhook to delete
					return true;
				}

				try {
					await sendSevenApiRequest.call(this, 'DELETE', `/webhook-endpoints/${pathParam(this.getNode(), webhookId)}`);
				} catch (error) {
					// 404 is fine - webhook may have already been deleted
					const err = error as IDataObject;
					const httpCode = err.httpCode || err.statusCode;
					if (String(httpCode) !== '404') {
						// Surface real removal failures (e.g. 403 missing `webhooks:delete`
						// scope) so a dangling subscription doesn't keep delivering events.
						throw new NodeApiError(this.getNode(), error as JsonObject, {
							message: 'Failed to remove SendSeven webhook subscription',
							description:
								'SendSeven could not delete the webhook subscription. The API token may be missing the "webhooks:delete" scope. The subscription may keep delivering events until removed.',
						});
					}
				}

				// Clean up stored data
				delete webhookData.webhookId;
				delete webhookData.secretKey;

				return true;
			},
		},
	};

	/**
	 * Process incoming webhook data
	 */
	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const req = this.getRequestObject();
		const rawBody: unknown = this.getBodyData();
		const event = this.getNodeParameter('event') as string;

		// --- SendSeven webhook verification handshake ---
		// Immediately after a webhook endpoint is created, SendSeven POSTs a
		// one-time verification challenge to the registered URL (NOT HMAC-signed):
		//   header  X-Sendseven-Event: verification
		//   body    { "type": "sendseven_verification", "challenge": "<32hex>", ... }
		// The subscriber MUST reply with HTTP status EXACTLY 200 and a JSON body
		// { "challenge": "<the same challenge>" }. A non-200 status (201/204) FAILS
		// verification and the endpoint never activates (no events are ever delivered).
		// We answer it here, before any event-type matching, and emit no workflow data
		// (a verification ping is not a real event).
		// Fail closed on a malformed payload: null / empty / array / scalar JSON would
		// otherwise throw below (500 + failed execution + Error Workflow, unsigned).
		if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
			this.getResponseObject().status(401).json({
				error: 'Invalid SendSeven webhook signature',
			});
			return { noWebhookResponse: true };
		}
		const body = rawBody as IDataObject;

		const verificationHeader = (req.headers['x-sendseven-event'] as string) || '';
		const isVerification =
			body.type === 'sendseven_verification' || verificationHeader === 'verification';
		if (isVerification) {
			// Unsigned input: echo only a short string (the real challenge is 32 hex).
			// Serializing e.g. a deeply nested array would throw (500 + failed execution).
			const challenge = body.challenge;
			if (typeof challenge !== 'string' || challenge === '' || challenge.length > 128) {
				this.getResponseObject().status(401).json({
					error: 'Invalid SendSeven webhook signature',
				});
				return { noWebhookResponse: true };
			}
			const res = this.getResponseObject();
			res.status(200).json({ challenge });
			return {
				noWebhookResponse: true,
			};
		}

		// --- Authenticity check (fail closed) ---
		// Every real delivery is HMAC-SHA256 signed with this webhook's secret_key.
		// Reject anything unsigned, forged, stale (> 5 min) or from an activation
		// that has no stored secret, BEFORE the workflow runs. Verified over the
		// RAW bytes (n8n keeps them on req.rawBody), never re-serialized JSON.
		const webhookData = this.getWorkflowStaticData('node');
		const headerOf = (name: string): string | undefined => {
			const v = req.headers[name];
			return Array.isArray(v) ? v[0] : v;
		};
		const check = verifyWebhookSignature(
			(req as unknown as { rawBody?: Buffer | string }).rawBody,
			headerOf('x-sendseven-signature'),
			headerOf('x-sendseven-timestamp'),
			webhookData.secretKey as string | undefined,
		);
		if (!check.ok) {
			const res = this.getResponseObject();
			res.status(401).json({
				error: 'Invalid SendSeven webhook signature',
				hint:
					check.reason === 'no signing secret stored for this webhook'
						? 'Deactivate and re-activate the workflow to create a new signed subscription.'
						: undefined,
			});
			return { noWebhookResponse: true };
		}

		// Validate event type matches.
		// SendSeven's delivered webhook envelope keys the event on the top-level
		// `type` field (NOT `event`). Falling back to `body.event` keeps the node
		// resilient if the envelope shape ever changes.
		const receivedEvent = (body.type || body.event) as string;
		if (receivedEvent !== event) {
			// Ignore events that don't match
			return {
				noWebhookResponse: true,
			};
		}

		// Extract and format the data based on event type
		const data = body.data as IDataObject || {};
		let formattedData: IDataObject;

		switch (receivedEvent) {
			case 'message.received':
			case 'message.sent':
			case 'message.delivered':
			case 'message.failed':
			case 'message.read': {
				const message = data.message as IDataObject || {};
				const contact = data.contact as IDataObject || {};
				const conversation = data.conversation as IDataObject || {};

				formattedData = {
					id: message.id || body.event_id,
					event: receivedEvent,
					message: formatMessageResponse(message),
					contact: contact.id ? formatContactResponse(contact) : null,
					conversation: conversation.id ? formatConversationResponse(conversation) : null,
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'conversation.created':
			case 'conversation.closed':
			case 'conversation.assigned':
			case 'conversation.reopened': {
				const conversation = data.conversation as IDataObject || data;
				// Contact is top-level in newer payloads, nested under conversation in older ones
				const contact = (data.contact as IDataObject) || (conversation.contact as IDataObject) || {};

				formattedData = {
					// Prefer the per-event unique envelope id so reassignments are distinguishable
					id: receivedEvent === 'conversation.assigned'
						? (body.id || conversation.id || body.event_id)
						: (conversation.id || body.event_id),
					event: receivedEvent,
					conversation: formatConversationResponse(conversation),
					contact: contact.id ? formatContactResponse(contact) : null,
					timestamp: (body.created_at || body.timestamp),
				};

				if (receivedEvent === 'conversation.assigned') {
					const assignedTo = (data.assigned_to as IDataObject) || {};
					const assignedBy = (data.assigned_by as IDataObject) || {};
					const assignedUserId = data.assigned_user_id || assignedTo.id || assignedTo.user_id || conversation.assigned_user_id || null;
					formattedData.assignedUserId = assignedUserId;
					formattedData.assignedTo = assignedTo.id || assignedUserId
						? { id: assignedUserId, name: assignedTo.name ?? null, email: assignedTo.email ?? null }
						: null;
					formattedData.assignedBy = assignedBy.id
						? { id: assignedBy.id, name: assignedBy.name ?? null, email: assignedBy.email ?? null }
						: null;
					formattedData.previousAssignedUserId = data.previous_assigned_user_id ?? null;
					formattedData.assignmentSource = data.assignment_source ?? null;
					formattedData.flowId = data.flow_id ?? null;
					formattedData.flowRunId = data.flow_run_id ?? null;
				}
				break;
			}

			case 'conversation.tag_added':
			case 'conversation.tag_removed': {
				const conversation = data.conversation as IDataObject || {};
				const contact = (data.contact as IDataObject) || (conversation.contact as IDataObject) || {};
				const tag = (data.tag as IDataObject) || {};
				formattedData = {
					id: body.id || body.event_id,
					event: receivedEvent,
					conversation: formatConversationResponse(conversation),
					conversationId: conversation.id ?? null,
					tags: conversation.tags ?? [],
					contactId: conversation.contact_id ?? contact.id ?? null,
					contact: contact.id ? formatContactResponse(contact) : null,
					tag: { id: tag.id ?? null, name: tag.name ?? null, color: tag.color ?? null },
					actor: data.actor ?? null,
					origin: data.origin ?? null,
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'contact.created':
			case 'contact.updated':
			case 'contact.deleted': {
				const contact = data.contact as IDataObject || data;

				formattedData = {
					id: contact.id || body.event_id,
					event: receivedEvent,
					contact: formatContactResponse(contact),
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'contact.tag_added':
			case 'contact.tag_removed': {
				const contact = data.contact as IDataObject || {};
				const tag = (data.tag as IDataObject) || {};
				formattedData = {
					id: body.id || body.event_id,
					event: receivedEvent,
					contactId: contact.id ?? null,
					contact: contact.id ? formatContactResponse(contact) : null,
					tag: { id: tag.id ?? null, name: tag.name ?? null },
					tags: contact.tags ?? [],
					origin: data.origin ?? null,
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'contact.subscribed':
			case 'contact.unsubscribed': {
				const contact = data.contact as IDataObject || {};
				const subscription = data.subscription as IDataObject || {};

				formattedData = {
					id: contact.id || body.event_id,
					event: receivedEvent,
					contact: contact.id ? formatContactResponse(contact) : null,
					subscription: {
						listId: subscription.list_id,
						listName: subscription.list_name,
						channelType: subscription.channel_type,
						channelId: subscription.channel_id,
						status: subscription.status,
						optInMethod: subscription.opt_in_method,
					},
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'contact.tracking_consent_changed': {
				formattedData = {
					id: data.contact_id || body.event_id,
					event: receivedEvent,
					contactId: data.contact_id,
					email: data.email,
					status: data.status,
					previousStatus: data.previous_status,
					source: data.source,
					changedAt: data.changed_at,
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'email.received':
			case 'email.sent':
			case 'email.delivered':
			case 'email.bounced':
			case 'email.opened': {
				const email = data.email as IDataObject || {};
				const contact = data.contact as IDataObject || {};
				const conversation = data.conversation as IDataObject || {};

				formattedData = {
					id: email.id || body.event_id,
					event: receivedEvent,
					email,
					contact: contact.id ? formatContactResponse(contact) : null,
					conversation: conversation.id ? formatConversationResponse(conversation) : null,
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'conversation.transcript.created': {
				// Transcript export finished — surface the download URL and metadata
				// so a downstream node (e.g. HTTP Request) can fetch the PDF/ZIP and
				// store it elsewhere. NOTE: `downloadUrl` is a short-lived signed URL;
				// if the workflow runs after it expires, re-fetch a fresh URL via
				// `pollUrl` (GET /conversations/{id}/transcript/{job_id}).
				const conversation = data.conversation as IDataObject || {};

				formattedData = {
					id: (data.job_id as string) || body.event_id,
					event: receivedEvent,
					jobId: data.job_id,
					conversationId: data.conversation_id,
					contactId: data.contact_id,
					format: data.format,
					downloadUrl: data.download_url,
					downloadUrlExpiresAt: data.download_url_expires_at,
					downloadUrlExpiresInMinutes: data.download_url_expires_in_minutes,
					pollUrl: data.poll_url,
					filename: data.filename,
					conversation: conversation.id ? formatConversationResponse(conversation) : null,
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'attachment.summarized': {
				// summary.text / sections come from a customer-sent file: untrusted data.
				const summary = (data.summary as IDataObject) || {};

				formattedData = {
					id: body.event_id || body.id,
					event: receivedEvent,
					attachmentId: data.attachment_id,
					messageId: data.message_id,
					conversationId: data.conversation_id,
					contactId: data.contact_id,
					channelId: data.channel_id,
					summary: {
						status: summary.status,
						kind: summary.kind,
						text: summary.text,
						sections: summary.sections,
						pagesRead: summary.pages_read,
						pagesTotal: summary.pages_total,
						truncated: summary.truncated,
						model: summary.model,
						source: summary.source,
						createdAt: summary.created_at,
						updatedAt: summary.updated_at,
					},
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'link.clicked': {
				formattedData = {
					id: body.event_id,
					event: receivedEvent,
					data,
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'campaign.sent': {
				const campaign = data.campaign as IDataObject || data;

				formattedData = {
					id: campaign.id || body.event_id,
					event: receivedEvent,
					campaign: {
						id: campaign.id,
						name: campaign.name,
						type: campaign.type,
						status: campaign.status,
						sentCount: campaign.sent_count,
						deliveredCount: campaign.delivered_count,
						failedCount: campaign.failed_count,
						sentAt: campaign.sent_at,
					},
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			case 'team_chat.message.created': {
				// CHANNEL messages only - SendSeven never publishes this event for
				// Team Chat direct messages (no DM webhook exists at all).
				const channel = data.channel as IDataObject || {};
				const message = data.message as IDataObject || {};

				// Client-side channel filter: the backend has no per-subscription
				// channel filter, so a configured "Channel Filter" is matched here
				// against the incoming channel's id or name (accepting "#name" or
				// a bare name, case-insensitively). Non-matching events are dropped.
				const channelFilter = (this.getNodeParameter('channelFilter', '') as string).trim();
				if (channelFilter) {
					const normalizedFilter = channelFilter.replace(/^#/, '').toLowerCase();
					const channelId = String(channel.id || '').toLowerCase();
					const channelName = String(channel.name || '').replace(/^#/, '').toLowerCase();
					if (normalizedFilter !== channelId && normalizedFilter !== channelName) {
						return { noWebhookResponse: true };
					}
				}

				formattedData = {
					id: message.id || body.event_id,
					event: receivedEvent,
					channel: {
						id: channel.id,
						name: channel.name,
						displayName: channel.display_name,
						allowBots: channel.allow_bots,
						isSystem: channel.is_system,
					},
					message: {
						id: message.id,
						channelId: message.channel_id,
						text: message.text,
						senderType: message.sender_type,
						isBot: message.sender_type === 'bot',
						senderUserId: message.sender_user_id,
						senderUsername: message.sender_username,
						botName: message.bot_name,
						mentionedUserIds: message.mentioned_user_ids || [],
						mentionedAll: message.mentioned_all || false,
						parentMessageId: message.parent_message_id,
						attachmentIds: message.attachment_ids || [],
						attachments: message.attachments || [],
						createdAt: message.created_at,
					},
					timestamp: (body.created_at || body.timestamp),
				};
				break;
			}

			default:
				// Pass through unknown events with raw data
				formattedData = {
					id: body.event_id,
					event: receivedEvent,
					data,
					timestamp: (body.created_at || body.timestamp),
					raw: body,
				};
		}

		return {
			workflowData: [
				[{ json: formattedData }],
			],
		};
	}
}
