# Whitecoat Club media rollout

## 1. Deploy uploads and direct downloads

Keep the S3 bucket private. In S3 → bucket → Permissions → CORS, merge this rule with any existing application rules. Replace the origins with the actual HTTPS production and staging URLs. Include localhost only when you use this bucket for local development.

```json
[
  {
    "AllowedOrigins": ["https://YOUR-APP.example.com", "https://YOUR-STAGING.example.com"],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["Content-Type", "If-None-Match", "Range"],
    "ExposeHeaders": ["ETag", "Content-Length", "Content-Range"],
    "MaxAgeSeconds": 3600
  }
]
```

On the IAM principal used by Vercel, allow `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, `s3:ListMultipartUploadParts` and `s3:AbortMultipartUpload` on the managed original prefix. Multipart creation, part upload and completion use `s3:PutObject`. Grant the reconciliation operator `s3:GetObject` and `s3:ListBucket` so S3 can distinguish missing objects from denied reads. If the bucket uses a customer-managed KMS key, grant the applicable S3 principals decrypt and data-key access on that key. [S3 CORS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ManageCorsUsing.html) · [Multipart permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html#mpuAndPermissions)

On Vercel, verify `S3_REGION`, `S3_S3_BUCKET_NAME`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `MONGODB_URI` and `JWT_SECRET` for the correct environment. Use staging MongoDB and S3 resources for staging. Deploy with the media worker flags unset until the next section is ready.

- In S3 → Management → Lifecycle rules, enable **Delete expired object delete markers or incomplete multipart uploads** for the managed media prefix. Use **8 days** for incomplete multipart uploads. The app retains upload sessions for 7 days.
- On the admin upload screen, choose the event, edition and album, add files and select **Upload**. **Verifying** means S3 has accepted the bytes and the app is confirming the object before publishing it. Use **Retry** or **Retry Failed** for failures. **Pause Uploads** stops active browser transfers. After refresh, reselect the original files shown in the saved queue and start the queue again. Multipart resumes from complete parts.
- The MVP upload limits remain 50 MB per image and 2 GB per video. The archive worker handles multiple files in one ZIP. Originals in albums with a PIN require the PIN for download and for playback when there is no public video preview.

## 2. Deploy the media worker

The worker reads private S3 originals, writes 640 px WebP thumbnails and 1600 px photo previews, and packages album originals into S3 using multipart output. It needs no MongoDB credentials.

1. Create a **Standard** SQS queue and a Standard dead-letter queue in the bucket's AWS region. Configure a redrive policy with 3 receives. Grant the bucket permission to send messages to the primary queue. In the queue policy, use `s3.amazonaws.com` as principal, `sqs:SendMessage` as action, the primary queue ARN as resource, and scope `aws:SourceArn` to the bucket ARN and `aws:SourceAccount` to the bucket owner's AWS account. [S3 destination permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/grant-destinations-permissions-to-s3.html)
2. In S3 → Properties → Event notifications, **add** the following rules to the existing configuration. Use **All object create events** and the primary queue for both rules.

   | Purpose | Prefix | Suffix |
   | --- | --- | --- |
   | Photo and video previews | `event-pics/` | empty |
   | Album ZIP | `whitecoat-jobs/archive/` | `/request.json` |

   The worker filters the first rule to paths containing `/media/`. S3 requires non-overlapping filters when rules use the same event types. Keep existing bucket notifications in place and merge routing where needed. [S3 event notification setup](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ways-to-add-notification-config-to-bucket.html)
3. Create an ECR repository named `whitecoat-media-worker`. With Docker and an AWS CLI session authorized for that repository, run the following from the repo root in PowerShell.

   ```powershell
   $MediaRegion = 'YOUR_S3_REGION'
   $MediaRegistry = 'YOUR_ACCOUNT_ID.dkr.ecr.YOUR_S3_REGION.amazonaws.com'
   $MediaImage = "$MediaRegistry/whitecoat-media-worker:v1"
   aws ecr get-login-password --region $MediaRegion | docker login --username AWS --password-stdin $MediaRegistry
   docker build --platform linux/amd64 -t $MediaImage workers/media
   docker push $MediaImage
   ```
4. In ECS, create a Linux x86_64 Fargate task definition for the image. Start with **1 vCPU and 2 GB RAM**, container logging to CloudWatch, and environment variables `MEDIA_QUEUE_URL` and `S3_DEFAULT_REGION`. Run it as a service with one desired task. The task needs network access to ECR, S3, SQS and CloudWatch through the configured VPC endpoints or outbound networking. Use the standard ECS execution role for image pulls and logs, plus a separate task role with these permissions. [ECS task IAM role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html)

   | Scope | Task role permissions |
   | --- | --- |
   | Media queue | `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility`, `sqs:SendMessage` |
   | Bucket | `s3:ListBucket` for source listing and missing-original detection |
   | `event-pics/*` | `s3:GetObject` |
   | `whitecoat-previews/v1/*` | `s3:PutObject` |
   | `whitecoat-jobs/archive/*` | `s3:GetObject`, `s3:PutObject`, `s3:AbortMultipartUpload` |

5. On the Vercel IAM principal, add `s3:GetObject` and `s3:DeleteObject` on `whitecoat-previews/v1/*`, and `s3:GetObject` and `s3:PutObject` on `whitecoat-jobs/archive/*`. Add a lifecycle rule to expire `whitecoat-jobs/archive/` objects after **3 days** and abort incomplete ZIP multipart uploads after **2 days**.
6. Backfill existing galleries, one event at a time. Use ECS → **Run task** with the same task definition and this container command override, replacing the bucket and event ID.

   ```text
   python,worker.py,backfill,YOUR_BUCKET,event-pics/YOUR_EVENT_ID/media/
   ```

   The one-off task queues existing originals. The service builds the previews. Check CloudWatch and the dead-letter queue before enabling previews. To process other source buckets, give the worker IAM access to those buckets and pass their bucket names to the backfill command.
7. Photo previews and video posters are enabled by default. Set `MEDIA_PREVIEWS_ENABLED=0` in the hosting environment only if you need to disable them temporarily. In Amplify, set `MEDIA_ARCHIVES_ENABLED=1` after the archive notifications and worker are ready. With the archive flag unset, the browser can package albums up to **100 files and 64 MB** directly from S3. Larger ZIPs use the worker.

### Generate previews from a workstation

New uploads generate previews in the admin browser for formats it can decode. For existing files and browser-unsupported formats, use the worker or run the backfill locally with FFmpeg on your PATH and the project's S3 and MongoDB variables in `.env.local`.

```powershell
node --env-file=.env.local scripts/backfill-media-previews.mjs --event nexus-founders
```

The script processes active editions first, skips existing previews, and adds only WebP derivatives under `whitecoat-previews/v1/`. It reads the originals and MongoDB metadata. This command can be rerun after a partial job. Use `--first-edition` to process only the default edition.

## 3. Reconcile old broken album entries

Find the attendee folder ID from the admin album link. Use the operator's `.env.local` targeting the intended database and bucket, and run the read-only report from the repo root.

```powershell
node --env-file=.env.local scripts/audit-media.mjs --album YOUR_ATTENDEE_FOLDER_ID
```

The output is one JSON line per file plus totals. Keep uploaded objects marked `present`. Investigate `unverified` and `size-mismatch` separately. Only `missing` is eligible for quarantine. If a previously interrupted upload could still be in progress, let it finish before auditing that album.

After reviewing the report and taking a MongoDB backup, rerun with `--quarantine` to recheck the album and move confirmed missing rows to `media_quarantine` in MongoDB transactions. This requires Atlas or another replica set with transaction support. Originals and S3 objects are untouched. Re-upload the original local files listed as missing.

```powershell
node --env-file=.env.local scripts/audit-media.mjs --album YOUR_ATTENDEE_FOLDER_ID --quarantine
```
