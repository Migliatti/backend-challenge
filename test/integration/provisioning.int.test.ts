import { afterAll, describe, expect, test } from 'bun:test';
import { GetQueueAttributesCommand, GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import {
  GetTopicAttributesCommand, ListSubscriptionsByTopicCommand, ListTopicsCommand, SNSClient,
} from '@aws-sdk/client-sns';
import { testConfig } from '../harness';

/**
 * Reads the real LocalStack state created by localstack/init-sqs.sh and asserts
 * the spec 1.3 provisioning: queues, redrive policy, SNS topic and its test subscriber.
 * No mocks: every assertion is made against the running LocalStack.
 */
const config = testConfig();
const credentials = { accessKeyId: 'test', secretAccessKey: 'test' };
const sqs = new SQSClient({ region: config.awsRegion, endpoint: config.sqsEndpoint, credentials });
const sns = new SNSClient({ region: config.awsRegion, endpoint: config.sqsEndpoint, credentials });

async function queue(name: string): Promise<{ url: string; attrs: Record<string, string> }> {
  const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: name }));
  const { Attributes } = await sqs.send(
    new GetQueueAttributesCommand({ QueueUrl: QueueUrl!, AttributeNames: ['All'] }),
  );
  return { url: QueueUrl!, attrs: Attributes ?? {} };
}

async function topicArn(name: string): Promise<string | undefined> {
  let token: string | undefined;
  do {
    const page = await sns.send(new ListTopicsCommand({ NextToken: token }));
    const found = page.Topics?.find((t) => t.TopicArn?.endsWith(`:${name}`));
    if (found) return found.TopicArn;
    token = page.NextToken;
  } while (token);
  return undefined;
}

afterAll(() => {
  sqs.destroy();
  sns.destroy();
});

describe('LocalStack provisioning (spec 1.3)', () => {
  test('wager-transactions.fifo is FIFO, dedup disabled, redriving to the DLQ after 5 receives', async () => {
    const main = await queue('wager-transactions.fifo');
    const dlq = await queue('wager-transactions-dlq.fifo');

    expect(main.attrs.FifoQueue).toBe('true');
    expect(main.attrs.ContentBasedDeduplication).toBe('false');
    expect(dlq.attrs.FifoQueue).toBe('true');
    expect(dlq.attrs.ContentBasedDeduplication).toBe('false');

    const redrive = JSON.parse(main.attrs.RedrivePolicy ?? '{}') as { deadLetterTargetArn?: string; maxReceiveCount?: unknown };
    expect(redrive.deadLetterTargetArn).toBe(dlq.attrs.QueueArn);
    expect(String(redrive.maxReceiveCount)).toBe('5');
  });

  test('wagering-events SNS topic exists and the test queue is subscribed to it', async () => {
    const arn = await topicArn('wagering-events');
    expect(arn).toBeDefined();

    const topic = await sns.send(new GetTopicAttributesCommand({ TopicArn: arn! }));
    expect(topic.Attributes?.TopicArn).toBe(arn);

    const testQueue = await queue('wagering-events-test');
    const subs = await sns.send(new ListSubscriptionsByTopicCommand({ TopicArn: arn! }));
    const sub = subs.Subscriptions?.find((s) => s.Protocol === 'sqs' && s.Endpoint === testQueue.attrs.QueueArn);
    expect(sub).toBeDefined();
    expect(sub?.SubscriptionArn).not.toBe('PendingConfirmation');
  });
});
