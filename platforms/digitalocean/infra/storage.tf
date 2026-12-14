# Blobs: a private Spaces bucket (no CDN: every read is the Node host's or a presigned URL's), and
# a key that may read and write it alone. Managing a bucket needs Spaces keys in the provider
# (SPACES_ACCESS_KEY_ID and SPACES_SECRET_ACCESS_KEY, besides the API token).

resource "digitalocean_spaces_bucket" "sites" {
  name   = local.bucket
  region = var.region
  acl    = "private"

  # Chunked MCP uploads are staged under uploads/<id>/ for at most an hour; sweep any leftovers.
  # Uploads presigned to sites/<id>/_staged/ are deleted by the host's maintenance (every 15
  # minutes) once their URLs expire, which no prefix rule can match.
  lifecycle_rule {
    id                                     = "expire-staged-uploads"
    enabled                                = true
    prefix                                 = "uploads/"
    abort_incomplete_multipart_upload_days = 7

    expiration {
      days = 1
    }
  }
}

resource "digitalocean_spaces_key" "fling" {
  name = "${var.name}-sites"

  grant {
    bucket     = digitalocean_spaces_bucket.sites.name
    permission = "readwrite"
  }
}

# Site files (the API's servers/site-files.ts): a site's page uploads to and downloads from the
# bucket through presigned URLs its server makes, so the bucket answers CORS for the sites'
# origins. The URL is the authority; CORS only lets the page read the answer.
resource "digitalocean_spaces_bucket_cors_configuration" "sites" {
  bucket = digitalocean_spaces_bucket.sites.id
  region = var.region

  cors_rule {
    allowed_methods = ["GET", "HEAD", "PUT"]
    allowed_origins = ["https://*.${var.sites_domain}"]
    allowed_headers = ["content-type"]
    expose_headers  = ["content-length", "content-type", "content-disposition"]
    max_age_seconds = 3600
  }
}
