# The one-minute tick: EventBridge Scheduler invokes the function every minute with
# {"fling":"notify"}, which drains the outboxes: the notifications' email (var.mail) and the sites'
# webhook deliveries (var.webhooks). It exists with either; without both, nothing here does. The
# scheduler invokes through its own role, so the function needs no resource-based permission for it
# (unlike an EventBridge rule).

locals {
  tick_on = local.mail != null || var.webhooks
}

data "aws_iam_policy_document" "scheduler_trust" {
  count = local.tick_on ? 1 : 0

  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "notify" {
  count = local.tick_on ? 1 : 0

  name               = "${local.name}-notify"
  assume_role_policy = data.aws_iam_policy_document.scheduler_trust[0].json
}

data "aws_iam_policy_document" "notify" {
  count = local.tick_on ? 1 : 0

  statement {
    sid       = "InvokeApi"
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.api.arn]
  }
}

resource "aws_iam_role_policy" "notify" {
  count = local.tick_on ? 1 : 0

  name   = "invoke-api"
  role   = aws_iam_role.notify[0].id
  policy = data.aws_iam_policy_document.notify[0].json
}

resource "aws_scheduler_schedule" "notify" {
  count = local.tick_on ? 1 : 0

  name                = "${local.name}-notify"
  description         = "Drains ${var.name} (${var.env})'s notifications and webhooks every minute."
  schedule_expression = "rate(1 minute)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.api.arn
    role_arn = aws_iam_role.notify[0].arn
    input    = jsonencode({ fling = "notify" })

    # A missed tick only delays mail and webhook deliveries until the next one, which drains from
    # where the last stopped.
    retry_policy {
      maximum_event_age_in_seconds = 60
      maximum_retry_attempts       = 0
    }
  }
}
