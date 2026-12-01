#!/bin/sh
set -eu
# Integration events (outbox publisher).
awslocal sqs create-queue --queue-name wallet-events.fifo \
  --attributes FifoQueue=true,ContentBasedDeduplication=false
DLQ_URL=$(awslocal sqs create-queue --queue-name wager-transactions-dlq.fifo \
  --attributes FifoQueue=true,ContentBasedDeduplication=false \
  --query QueueUrl --output text)
DLQ_ARN=$(awslocal sqs get-queue-attributes --queue-url "$DLQ_URL" \
  --attribute-names QueueArn --query Attributes.QueueArn --output text)
awslocal sqs create-queue --queue-name wager-transactions.fifo --attributes "{
  \"FifoQueue\": \"true\",
  \"ContentBasedDeduplication\": \"false\",
  \"VisibilityTimeout\": \"30\",
  \"RedrivePolicy\": \"{\\\"deadLetterTargetArn\\\":\\\"$DLQ_ARN\\\",\\\"maxReceiveCount\\\":\\\"5\\\"}\"
}"
# Domain events destination (ADR 0005): SNS topic with a subscribed test queue.
# Created last: the compose healthcheck waits on the subscription.
TOPIC_ARN=$(awslocal sns create-topic --name wagering-events --query TopicArn --output text)
EVENTS_TEST_URL=$(awslocal sqs create-queue --queue-name wagering-events-test --query QueueUrl --output text)
EVENTS_TEST_ARN=$(awslocal sqs get-queue-attributes --queue-url "$EVENTS_TEST_URL" \
  --attribute-names QueueArn --query Attributes.QueueArn --output text)
awslocal sns subscribe --topic-arn "$TOPIC_ARN" --protocol sqs --notification-endpoint "$EVENTS_TEST_ARN" >/dev/null
echo "SQS queues and SNS topic ready"
