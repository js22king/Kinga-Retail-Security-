/**
 * TLS 1.3-only endpoints. PATENT PENDING. Kinga Retail Security.
 *
 * API Gateway's default execute-api endpoints also accept TLS 1.2, and HTTP API custom domains
 * offer no TLS 1.3-only policy. So the app reaches the HTTP API and the WebSocket API through
 * CloudFront distributions on our own domains with the TLSv1.3_2025 viewer policy (TLS 1.2 and
 * older are refused) and HSTS for two years with preload. AWS IoT Core's data endpoint is switched
 * to its TLS 1.3-only policy.
 *
 * Needs, per stage, in cdk.json context or -c flags:
 *   apiDomain, realtimeDomain   e.g. api.kinga.example, live.kinga.example
 *   edgeCertificateArn          ACM certificate in us-east-1 covering both names
 * Without them the stack deploys on the default endpoints and prints a warning output.
 */
import { CfnOutput, Duration, Fn, Stack } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId } from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';

export const VIEWER_TLS_POLICY = cloudfront.SecurityPolicyProtocol.TLS_V1_3_2025;
export const IOT_TLS_POLICY = 'IoTSecurityPolicy_TLS13_1_3_2022_10';
export const HSTS_MAX_AGE = Duration.days(730);

export interface Tls13EdgeProps {
  /** HTTP API endpoint, e.g. https://abc.execute-api.us-east-1.amazonaws.com */
  apiEndpoint: string;
  /** WebSocket stage URL, e.g. wss://abc.execute-api.us-east-1.amazonaws.com/live */
  realtimeUrl: string;
}

export class Tls13Edge extends Construct {
  readonly apiUrl?: string;
  readonly realtimeUrl?: string;

  constructor(scope: Construct, id: string, props: Tls13EdgeProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const apiDomain = this.node.tryGetContext('apiDomain') as string | undefined;
    const realtimeDomain = this.node.tryGetContext('realtimeDomain') as string | undefined;
    const certArn = this.node.tryGetContext('edgeCertificateArn') as string | undefined;

    // IoT Core: hubs and gateways connect over MQTT on 8883 with mutual TLS; refuse anything below 1.3.
    new AwsCustomResource(this, 'IotTls13', {
      onUpdate: {
        service: 'Iot',
        action: 'updateDomainConfiguration',
        parameters: { domainConfigurationName: 'iot:Data-ATS', tlsConfig: { securityPolicy: IOT_TLS_POLICY } },
        physicalResourceId: PhysicalResourceId.of('iot-data-ats-tls13'),
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({ resources: [`arn:${stack.partition}:iot:${stack.region}:${stack.account}:domainconfiguration/iot:Data-ATS/*`] }),
      installLatestAwsSdk: false,
    });

    if (!apiDomain || !realtimeDomain || !certArn) {
      new CfnOutput(this, 'Tls13Warning', {
        value: 'TLS 1.3-only edge not deployed: set apiDomain, realtimeDomain and edgeCertificateArn context. Default API Gateway endpoints still accept TLS 1.2.',
      });
      return;
    }
    const certificate = acm.Certificate.fromCertificateArn(this, 'EdgeCert', certArn);
    const headers = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      securityHeadersBehavior: {
        strictTransportSecurity: { accessControlMaxAge: HSTS_MAX_AGE, includeSubdomains: true, preload: true, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
      },
    });
    const host = (url: string) => Fn.select(2, Fn.split('/', url));
    const edge = (name: string, domain: string, origin: origins.HttpOrigin) =>
      new cloudfront.Distribution(this, name, {
        domainNames: [domain],
        certificate,
        minimumProtocolVersion: VIEWER_TLS_POLICY,
        httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
        defaultBehavior: {
          origin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: headers,
        },
      });

    // Origin side is TLS 1.2+ (CloudFront's highest origin option) inside AWS's network.
    const apiEdge = edge('ApiEdge', apiDomain, new origins.HttpOrigin(host(props.apiEndpoint), { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY, originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2] }));
    const wsEdge = edge('RealtimeEdge', realtimeDomain, new origins.HttpOrigin(host(props.realtimeUrl), {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      originPath: '/live',
    }));
    this.apiUrl = `https://${apiDomain}`;
    this.realtimeUrl = `wss://${realtimeDomain}`;
    new CfnOutput(this, 'Tls13ApiUrl', { value: this.apiUrl });
    new CfnOutput(this, 'Tls13RealtimeUrl', { value: this.realtimeUrl });
    new CfnOutput(this, 'Tls13DnsTargets', { value: Fn.join(' ', [apiEdge.distributionDomainName, wsEdge.distributionDomainName]) });
  }
}
