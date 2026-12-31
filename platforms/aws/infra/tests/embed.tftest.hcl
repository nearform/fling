# EMBED_ORIGINS (edge.tf), planned against mocked providers: no AWS account or credentials needed
# (scripts/check-terraform.mjs runs it in the gate). Without it nothing of the app may be framed;
# with it, /embed/review/* alone, by those origins.

mock_provider "aws" {
  mock_data "aws_region" {
    defaults = { region = "eu-west-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
}

mock_provider "aws" {
  alias           = "us_east_1"
  override_during = plan

  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/example"
      domain_validation_options = [{
        domain_name           = "fling.example.test"
        resource_record_name  = "_example.fling.example.test"
        resource_record_type  = "CNAME"
        resource_record_value = "_example.acm-validations.aws"
      }]
    }
  }

  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/example" }
  }
}

mock_provider "archive" {}

variables {
  namespace     = "example"
  env           = "production"
  bucket_prefix = "example-test-"
  hostname      = "fling.example.test"
  zone_id       = "Z0000000000000"
  github = {
    owner    = "example-org"
    owner_id = "1000001"
    repo     = "fling"
    repo_id  = "2000002"
  }
  github_oidc_provider_arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
}

run "without_embedding" {
  command = plan

  assert {
    condition = (
      length(aws_cloudfront_response_headers_policy.embed) == 0 &&
      !contains(aws_cloudfront_distribution.app.ordered_cache_behavior[*].path_pattern, "/embed/review/*")
    )
    error_message = "Without EMBED_ORIGINS nothing of the app may be framed."
  }
}

run "with_embedding" {
  command = plan

  variables {
    instance = { EMBED_ORIGINS = "https://chat.example.test, https://Other.example.test" }
  }

  assert {
    condition = (
      aws_cloudfront_response_headers_policy.embed[0].security_headers_config[0].content_security_policy[0].content_security_policy
      == "frame-ancestors 'self' https://chat.example.test https://other.example.test"
    )
    error_message = "The origins named, and the app itself, may frame the review page."
  }

  assert {
    condition     = contains(aws_cloudfront_distribution.app.ordered_cache_behavior[*].path_pattern, "/embed/review/*")
    error_message = "The embedded review page has a behaviour of its own."
  }
}
