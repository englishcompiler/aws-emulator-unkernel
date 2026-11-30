// What the sidebar and Home know about each service: metadata only, so the
// shell can draw the tree without loading the console (console/*).

export interface ServiceMeta {
	id: string;
	icon: string;
	title: string;
	category: string;
	blurb: string;
	/** AWS CLI service name, boto3 client name, JS SDK v3 package/client. */
	cli: string;
	boto: string;
	js: [pkg: string, client: string];
	/** A representative read call for the snippets. */
	example: { cli: string; py: string; js: string };
	docs: string;
}

export const CATEGORIES = ["Storage", "Database", "Messaging & events", "Compute", "Security & identity", "Management", "Networking & delivery"] as const;

const svc = (id: string, icon: string, title: string, category: (typeof CATEGORIES)[number], blurb: string, cli: string, boto: string, js: [string, string],
	example: [cli: string, py: string, jsCommand: string], docs: string): ServiceMeta =>
	({ id, icon, title, category, blurb, cli, boto, js, example: { cli: example[0], py: example[1], js: example[2] }, docs });

export const SERVICES: ServiceMeta[] = [
	svc("s3", "🪣", "S3", "Storage", "Object storage: buckets of files (objects) addressed by key.", "s3api", "s3", ["@aws-sdk/client-s3", "S3Client"],
		["aws s3 ls", "s3.list_buckets()", "ListBucketsCommand({})"], "https://docs.aws.amazon.com/s3/"),
	svc("ecr", "📦", "ECR", "Storage", "Container image registry: repositories for Docker/OCI images.", "ecr", "ecr", ["@aws-sdk/client-ecr", "ECRClient"],
		["aws ecr describe-repositories", "ecr.describe_repositories()", "DescribeRepositoriesCommand({})"], "https://docs.aws.amazon.com/ecr/"),
	svc("rds", "🐘", "RDS", "Database", "Relational databases: PostgreSQL, MySQL and MariaDB wire-compatible engines, each on its own port.", "rds", "rds", ["@aws-sdk/client-rds", "RDSClient"],
		["aws rds describe-db-instances", "rds.describe_db_instances()", "DescribeDBInstancesCommand({})"], "https://docs.aws.amazon.com/rds/"),
	svc("elasticache", "⚡", "ElastiCache", "Database", "In-memory caches: Redis, Valkey and Memcached wire-compatible engines, each on its own port.", "elasticache", "elasticache", ["@aws-sdk/client-elasticache", "ElastiCacheClient"],
		["aws elasticache describe-cache-clusters --show-cache-node-info", "elasticache.describe_cache_clusters(ShowCacheNodeInfo=True)", "DescribeCacheClustersCommand({ ShowCacheNodeInfo: true })"], "https://docs.aws.amazon.com/elasticache/"),
	svc("dynamodb", "🗄️", "DynamoDB", "Database", "Key-value and document database: tables of items with a partition (and optional sort) key.", "dynamodb", "dynamodb", ["@aws-sdk/client-dynamodb", "DynamoDBClient"],
		["aws dynamodb list-tables", "dynamodb.list_tables()", "ListTablesCommand({})"], "https://docs.aws.amazon.com/dynamodb/"),
	svc("sqs", "📨", "SQS", "Messaging & events", "Message queues: producers send messages, consumers receive and delete them.", "sqs", "sqs", ["@aws-sdk/client-sqs", "SQSClient"],
		["aws sqs list-queues", "sqs.list_queues()", "ListQueuesCommand({})"], "https://docs.aws.amazon.com/sqs/"),
	svc("sns", "📣", "SNS", "Messaging & events", "Pub/sub topics: publish once, deliver to every subscription (SQS, HTTP, Lambda, email).", "sns", "sns", ["@aws-sdk/client-sns", "SNSClient"],
		["aws sns list-topics", "sns.list_topics()", "ListTopicsCommand({})"], "https://docs.aws.amazon.com/sns/"),
	svc("events", "🎯", "EventBridge", "Messaging & events", "Event buses and rules: route events matching a pattern to targets.", "events", "events", ["@aws-sdk/client-eventbridge", "EventBridgeClient"],
		["aws events list-event-buses", "events.list_event_buses()", "ListEventBusesCommand({})"], "https://docs.aws.amazon.com/eventbridge/"),
	svc("kinesis", "🌊", "Kinesis", "Messaging & events", "Data streams: ordered records in shards, read by position.", "kinesis", "kinesis", ["@aws-sdk/client-kinesis", "KinesisClient"],
		["aws kinesis list-streams", "kinesis.list_streams()", "ListStreamsCommand({})"], "https://docs.aws.amazon.com/kinesis/"),
	svc("scheduler", "⏰", "Scheduler", "Messaging & events", "EventBridge Scheduler: one-off and recurring invocations of a target.", "scheduler", "scheduler", ["@aws-sdk/client-scheduler", "SchedulerClient"],
		["aws scheduler list-schedules", "scheduler.list_schedules()", "ListSchedulesCommand({})"], "https://docs.aws.amazon.com/scheduler/"),
	svc("lambda", "λ", "Lambda", "Compute", "Functions: code that runs on an event. Create from a zip, invoke with a JSON payload.", "lambda", "lambda", ["@aws-sdk/client-lambda", "LambdaClient"],
		["aws lambda list-functions", "awslambda.list_functions()", "ListFunctionsCommand({})"], "https://docs.aws.amazon.com/lambda/"),
	svc("stepfunctions", "🔀", "Step Functions", "Compute", "State machines (Amazon States Language) and their executions.", "stepfunctions", "stepfunctions", ["@aws-sdk/client-sfn", "SFNClient"],
		["aws stepfunctions list-state-machines", "sfn.list_state_machines()", "ListStateMachinesCommand({})"], "https://docs.aws.amazon.com/step-functions/"),
	svc("iam", "👤", "IAM", "Security & identity", "Users, roles and policies.", "iam", "iam", ["@aws-sdk/client-iam", "IAMClient"],
		["aws iam list-users", "iam.list_users()", "ListUsersCommand({})"], "https://docs.aws.amazon.com/iam/"),
	svc("kms", "🗝️", "KMS", "Security & identity", "Encryption keys: create keys and aliases, encrypt and decrypt.", "kms", "kms", ["@aws-sdk/client-kms", "KMSClient"],
		["aws kms list-keys", "kms.list_keys()", "ListKeysCommand({})"], "https://docs.aws.amazon.com/kms/"),
	svc("secrets", "🔑", "Secrets Manager", "Security & identity", "Secrets with versions: database passwords, API keys.", "secretsmanager", "secretsmanager", ["@aws-sdk/client-secrets-manager", "SecretsManagerClient"],
		["aws secretsmanager list-secrets", "secretsmanager.list_secrets()", "ListSecretsCommand({})"], "https://docs.aws.amazon.com/secretsmanager/"),
	svc("cognito", "🪪", "Cognito", "Security & identity", "User pools: sign-up, sign-in and user directories for your app.", "cognito-idp", "cognito-idp", ["@aws-sdk/client-cognito-identity-provider", "CognitoIdentityProviderClient"],
		["aws cognito-idp list-user-pools --max-results 20", "cognito.list_user_pools(MaxResults=20)", "ListUserPoolsCommand({ MaxResults: 20 })"], "https://docs.aws.amazon.com/cognito/"),
	svc("acm", "📜", "Certificate Manager", "Security & identity", "TLS certificates: request, list and inspect.", "acm", "acm", ["@aws-sdk/client-acm", "ACMClient"],
		["aws acm list-certificates", "acm.list_certificates()", "ListCertificatesCommand({})"], "https://docs.aws.amazon.com/acm/"),
	svc("ssm", "🧩", "Parameter Store", "Management", "Configuration values and secure strings, organised by path.", "ssm", "ssm", ["@aws-sdk/client-ssm", "SSMClient"],
		["aws ssm describe-parameters", "ssm.describe_parameters()", "DescribeParametersCommand({})"], "https://docs.aws.amazon.com/systems-manager/latest/userguide/systems-manager-parameter-store.html"),
	svc("cwlogs", "📄", "CloudWatch Logs", "Management", "Log groups, streams and events.", "logs", "logs", ["@aws-sdk/client-cloudwatch-logs", "CloudWatchLogsClient"],
		["aws logs describe-log-groups", "logs.describe_log_groups()", "DescribeLogGroupsCommand({})"], "https://docs.aws.amazon.com/cloudwatch/"),
	svc("cloudwatch", "📈", "CloudWatch Metrics", "Management", "Custom metrics and alarms on them.", "cloudwatch", "cloudwatch", ["@aws-sdk/client-cloudwatch", "CloudWatchClient"],
		["aws cloudwatch list-metrics", "cloudwatch.list_metrics()", "ListMetricsCommand({})"], "https://docs.aws.amazon.com/cloudwatch/"),
	svc("cloudformation", "🏗️", "CloudFormation", "Management", "Stacks: deploy resources from a template, see their resources and events.", "cloudformation", "cloudformation", ["@aws-sdk/client-cloudformation", "CloudFormationClient"],
		["aws cloudformation describe-stacks", "cfn.describe_stacks()", "DescribeStacksCommand({})"], "https://docs.aws.amazon.com/cloudformation/"),
	svc("apigateway", "🚪", "API Gateway", "Networking & delivery", "REST APIs: resources, methods and integrations.", "apigateway", "apigateway", ["@aws-sdk/client-api-gateway", "APIGatewayClient"],
		["aws apigateway get-rest-apis", "apigw.get_rest_apis()", "GetRestApisCommand({})"], "https://docs.aws.amazon.com/apigateway/"),
	svc("route53", "🧭", "Route 53", "Networking & delivery", "DNS: hosted zones and their record sets.", "route53", "route53", ["@aws-sdk/client-route-53", "Route53Client"],
		["aws route53 list-hosted-zones", "route53.list_hosted_zones()", "ListHostedZonesCommand({})"], "https://docs.aws.amazon.com/route53/"),
	svc("ses", "✉️", "SES", "Networking & delivery", "Email: verified identities and sending (captured, never delivered).", "sesv2", "sesv2", ["@aws-sdk/client-sesv2", "SESv2Client"],
		["aws sesv2 list-email-identities", "ses.list_email_identities()", "ListEmailIdentitiesCommand({})"], "https://docs.aws.amazon.com/ses/"),
];

export const serviceById = (id: string) => SERVICES.find((s) => s.id === id);
