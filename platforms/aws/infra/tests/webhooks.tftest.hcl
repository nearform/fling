# var.webhooks (tick.tf, servers.tf's site-secrets-key), planned against mocked providers: no AWS
# account or credentials needed (scripts/check-terraform.mjs runs it in the gate). Without it the
# function has no WEBHOOKS and, without mail and servers, there is no tick and no key; with it,
# WEBHOOKS, the every-minute schedule and the key, without anything of mail or site servers.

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

run "without_webhooks" {
  command = plan

  assert {
    condition = (
      !contains(keys(local.environment), "WEBHOOKS") &&
      length(aws_scheduler_schedule.notify) == 0 &&
      length(aws_ssm_parameter.site_secrets_key) == 0
    )
    error_message = "Without webhooks, mail or servers: no WEBHOOKS, no tick and no site secrets key."
  }
}

run "with_webhooks" {
  command = plan

  variables {
    webhooks = true
  }

  assert {
    condition     = local.environment.WEBHOOKS == "true"
    error_message = "With webhooks, the function has WEBHOOKS on."
  }

  assert {
    condition = (
      aws_scheduler_schedule.notify[0].schedule_expression == "rate(1 minute)" &&
      aws_scheduler_schedule.notify[0].target[0].input == jsonencode({ fling = "notify" })
    )
    error_message = "With webhooks and no mail, the schedule still invokes the function every minute."
  }

  assert {
    condition = (
      length(aws_ssm_parameter.site_secrets_key) == 1 &&
      length(aws_ssm_parameter.site_data_key) == 0 &&
      length(aws_iam_role.server) == 0
    )
    error_message = "With webhooks, the site secrets key exists, and nothing else of site servers."
  }

  assert {
    condition = (
      length(aws_iam_role_policy.mail) == 0 &&
      length([for k in keys(local.environment) : k if startswith(k, "MAIL_")]) == 0
    )
    error_message = "Webhooks bring no mail."
  }
}

run "refuses_webhooks_in_environment" {
  command = plan

  variables {
    environment = { WEBHOOKS_ALLOW_PRIVATE = "on" }
  }

  expect_failures = [var.environment]
}

run "refuses_webhooks_in_instance" {
  command = plan

  variables {
    instance = { WEBHOOKS = "on" }
  }

  expect_failures = [var.instance]
}
