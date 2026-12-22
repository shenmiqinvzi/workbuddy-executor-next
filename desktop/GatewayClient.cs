using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace WorkBuddyNext.Desktop;

public sealed class GatewayException : Exception
{
    public int StatusCode { get; }
    public string? Code { get; }
    public string? RequestId { get; }

    public GatewayException(int statusCode, string? code, string message, string? requestId = null) : base(message)
    {
        StatusCode = statusCode;
        Code = code;
        RequestId = requestId;
    }
}

/// <summary>
/// The gateway could not be reached, or a request did not complete. HTTP-level failures use
/// <see cref="GatewayException"/> instead.
/// </summary>
public sealed class GatewayTransportException : Exception
{
    public string Code { get; }

    public GatewayTransportException(string code, string message, Exception? innerException = null)
        : base(message, innerException)
    {
        Code = code;
    }
}

/// <summary>Filters supported by the gateway's task list endpoint.</summary>
public sealed record TaskListQuery
{
    public string? State { get; init; }
    public string? ExecutorId { get; init; }
    public int Limit { get; init; } = 100;
    public int Offset { get; init; }
}

/// <summary>
/// Small, dependency-free client for the local WorkBuddy Executor HTTP API.
/// It sends the bearer token explicitly and never places credentials in URLs or logs.
/// </summary>
public sealed class GatewayClient : IDisposable
{
    private const int MaxTokenLength = 8192;
    private const int MaxTaskIdLength = 256;

    private readonly HttpClient _http;
    private readonly string? _token;
    private bool _disposed;

    public Uri BaseAddress { get; }

    public GatewayClient(string baseUrl, string? token = null, HttpMessageHandler? handler = null)
    {
        if (!TryNormalizeBaseAddress(baseUrl, out var baseAddress) || baseAddress is null)
        {
            throw new ArgumentException(
                "Gateway URL must be an absolute http(s) origin without credentials, query, fragment, or path.",
                nameof(baseUrl));
        }

        BaseAddress = baseAddress;
        _token = NormalizeToken(token);
        _http = new HttpClient(handler ?? CreateDefaultHandler())
        {
            BaseAddress = BaseAddress,
            Timeout = TimeSpan.FromSeconds(30)
        };
        _http.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    }

    /// <summary>
    /// Accepts only an http(s) origin. Credentials, queries, fragments and base paths are rejected so
    /// the token cannot be routed through an unexpected URL or leaked into a shared link.
    /// </summary>
    public static bool TryNormalizeBaseAddress(string? baseUrl, out Uri? baseAddress)
    {
        baseAddress = null;
        if (string.IsNullOrWhiteSpace(baseUrl))
        {
            return false;
        }

        var candidate = baseUrl.Trim();
        if (candidate.Any(ch => char.IsWhiteSpace(ch) || char.IsControl(ch)))
        {
            return false;
        }
        if (!Uri.TryCreate(candidate, UriKind.Absolute, out var uri))
        {
            return false;
        }
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)
        {
            return false;
        }
        if (!string.IsNullOrEmpty(uri.UserInfo) ||
            !string.IsNullOrEmpty(uri.Query) ||
            !string.IsNullOrEmpty(uri.Fragment) ||
            uri.AbsolutePath.Length > 1)
        {
            return false;
        }
        if (string.IsNullOrEmpty(uri.Host))
        {
            return false;
        }

        var authority = uri.GetLeftPart(UriPartial.Authority);
        if (!Uri.TryCreate(authority + "/", UriKind.Absolute, out var normalized) ||
            normalized.Scheme != uri.Scheme ||
            !string.Equals(normalized.Host, uri.Host, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        baseAddress = normalized;
        return true;
    }

    public async Task<JsonElement> GetHealthAsync(CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, "/health", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> ListTasksAsync(int limit = 100, CancellationToken cancellationToken = default)
    {
        ValidateRange(limit, 1, 500, nameof(limit));
        return await SendAsync(HttpMethod.Get, $"/workbench/v1/tasks?limit={limit}", null, cancellationToken)
            .ConfigureAwait(false);
    }

    public async Task<JsonElement> ListTasksAsync(TaskListQuery query, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(query);
        ValidateRange(query.Limit, 1, 500, nameof(query.Limit));
        ValidateRange(query.Offset, 0, 100000, nameof(query.Offset));
        var state = NormalizeFilter(query.State, nameof(query.State));
        var executorId = NormalizeFilter(query.ExecutorId, nameof(query.ExecutorId));

        var parameters = new List<string> { $"limit={query.Limit}" };
        if (state is not null)
        {
            parameters.Add($"state={Uri.EscapeDataString(state)}");
        }
        if (executorId is not null)
        {
            parameters.Add($"executorId={Uri.EscapeDataString(executorId)}");
        }
        if (query.Offset > 0)
        {
            parameters.Add($"offset={query.Offset}");
        }

        return await SendAsync(HttpMethod.Get, $"/workbench/v1/tasks?{string.Join("&", parameters)}", null,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> GetTaskAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        return await SendAsync(HttpMethod.Get, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}", null,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> GetTaskEventsAsync(string taskId, long after = 0, int limit = 500,
        CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        if (after < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(after), "The event cursor must not be negative.");
        }
        ValidateRange(limit, 1, 5000, nameof(limit));
        return await SendAsync(HttpMethod.Get,
            $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/events?after={after}&limit={limit}", null,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> GetTaskAttemptsAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        return await SendAsync(HttpMethod.Get, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/attempts", null,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> GetTaskReviewsAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        return await SendAsync(HttpMethod.Get, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/reviews", null,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> GetTaskChecksAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        return await SendAsync(HttpMethod.Get, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/checks", null,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> ExportTaskAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        return await SendAsync(HttpMethod.Get, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/export", null,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> GetModelsAsync(CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, "/workbench/v1/models", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> GetQuotaAsync(CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, "/workbench/v1/quota", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> GetStatsAsync(CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, "/workbench/v1/stats", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> GetWorkspacesAsync(CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, "/workbench/v1/workspaces", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> CreateTaskAsync(IDictionary<string, object?> contract,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(contract);
        if (contract.Count == 0)
        {
            throw new ArgumentException("Task contract must contain at least one field.", nameof(contract));
        }

        var payload = new Dictionary<string, object?>
        {
            ["operationId"] = Guid.NewGuid().ToString("N"),
            ["contract"] = contract
        };
        return await SendAsync(HttpMethod.Post, "/workbench/v1/tasks", payload, cancellationToken)
            .ConfigureAwait(false);
    }

    public async Task<JsonElement> CancelTaskAsync(string taskId, long expectedRevision, string? attemptId,
        string reason = "cancelled_from_desktop", CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        ValidateRevision(expectedRevision);
        ValidateOptionalId(attemptId, nameof(attemptId));
        var payload = new Dictionary<string, object?>
        {
            ["operationId"] = Guid.NewGuid().ToString("N"),
            ["expectedRevision"] = expectedRevision,
            ["expectedAttemptId"] = attemptId,
            ["reason"] = reason
        };
        return await SendAsync(HttpMethod.Post, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/cancel", payload,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> ConfirmStopAsync(string taskId, string? attemptId, string note,
        CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        ValidateOptionalId(attemptId, nameof(attemptId));
        var payload = new Dictionary<string, object?>
        {
            ["attemptId"] = attemptId,
            ["stopEvidence"] = new Dictionary<string, object?>
            {
                ["confirmed"] = true,
                ["source"] = "not_running",
                ["at"] = DateTimeOffset.UtcNow.ToString("O"),
                ["note"] = note,
                ["actor"] = "user"
            }
        };
        return await SendAsync(HttpMethod.Post, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/confirm-stop",
            payload, cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> ReworkTaskAsync(string taskId, long expectedRevision, string? attemptId,
        string reason = "rework_requested_from_desktop", CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        ValidateRevision(expectedRevision);
        ValidateOptionalId(attemptId, nameof(attemptId));
        var payload = new Dictionary<string, object?>
        {
            ["operationId"] = Guid.NewGuid().ToString("N"),
            ["expectedRevision"] = expectedRevision,
            ["expectedAttemptId"] = attemptId,
            ["reason"] = reason
        };
        return await SendAsync(HttpMethod.Post, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/rework", payload,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> ResumeTaskAsync(string taskId, long expectedRevision, string? attemptId,
        string input, CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        ValidateRevision(expectedRevision);
        ValidateOptionalId(attemptId, nameof(attemptId));
        if (string.IsNullOrWhiteSpace(input))
        {
            throw new ArgumentException("Resume input is required.", nameof(input));
        }
        if (input.Length > 100_000)
        {
            throw new ArgumentOutOfRangeException(nameof(input), "Resume input must be 100000 characters or fewer.");
        }

        var payload = new Dictionary<string, object?>
        {
            ["operationId"] = Guid.NewGuid().ToString("N"),
            ["expectedRevision"] = expectedRevision,
            ["expectedAttemptId"] = attemptId,
            ["input"] = input
        };
        return await SendAsync(HttpMethod.Post, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/resume", payload,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> SubmitReviewAsync(string taskId, long expectedRevision, string? attemptId,
        string verdict, string summary, string reviewer, bool independent = true,
        CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        ValidateRevision(expectedRevision);
        ValidateOptionalId(attemptId, nameof(attemptId));
        if (verdict is not ("passed" or "failed"))
        {
            throw new ArgumentException("Review verdict must be 'passed' or 'failed'.", nameof(verdict));
        }

        summary = NormalizeReviewSummary(summary);
        reviewer = NormalizeReviewer(reviewer);
        var payload = new Dictionary<string, object?>
        {
            ["operationId"] = Guid.NewGuid().ToString("N"),
            ["expectedRevision"] = expectedRevision,
            ["expectedAttemptId"] = attemptId,
            ["verdict"] = verdict,
            ["summary"] = summary,
            ["reviewer"] = reviewer,
            ["independent"] = independent
        };
        return await SendAsync(HttpMethod.Post, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/reviews", payload,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> AcceptTaskAsync(string taskId, long expectedRevision, string? attemptId,
        string? reviewId = null, CancellationToken cancellationToken = default)
    {
        var id = RequireTaskId(taskId);
        ValidateRevision(expectedRevision);
        ValidateOptionalId(attemptId, nameof(attemptId));
        ValidateOptionalId(reviewId, nameof(reviewId));
        var payload = new Dictionary<string, object?>
        {
            ["operationId"] = Guid.NewGuid().ToString("N"),
            ["expectedRevision"] = expectedRevision,
            ["expectedAttemptId"] = attemptId,
            ["reviewId"] = reviewId
        };
        return await SendAsync(HttpMethod.Post, $"/workbench/v1/tasks/{Uri.EscapeDataString(id)}/accept", payload,
            cancellationToken).ConfigureAwait(false);
    }

    private async Task<JsonElement> SendAsync(HttpMethod method, string path, object? payload,
        CancellationToken cancellationToken)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        cancellationToken.ThrowIfCancellationRequested();
        using var request = new HttpRequestMessage(method, path);
        if (_token is not null)
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _token);
        }
        if (payload is not null)
        {
            var json = JsonSerializer.Serialize(payload);
            request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        }

        try
        {
            using var response = await _http.SendAsync(request, cancellationToken).ConfigureAwait(false);
            var text = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            var statusCode = (int)response.StatusCode;
            var headerRequestId = response.Headers.TryGetValues("X-Request-Id", out var requestIds)
                ? requestIds.FirstOrDefault()
                : null;

            JsonElement root = default;
            var parsed = string.IsNullOrWhiteSpace(text);
            if (!parsed)
            {
                try
                {
                    using var document = JsonDocument.Parse(text);
                    root = document.RootElement.Clone();
                    parsed = true;
                }
                catch (JsonException)
                {
                    parsed = false;
                }
            }

            if (!response.IsSuccessStatusCode)
            {
                var code = TryGetString(root, "error", "code");
                var message = TryGetString(root, "error", "message")
                    ?? TryGetString(root, "message")
                    ?? $"Gateway returned HTTP {statusCode}";
                if (message.Length > 2000)
                {
                    message = message[..2000] + "…";
                }
                var requestId = TryGetString(root, "error", "requestId")
                    ?? TryGetString(root, "requestId")
                    ?? headerRequestId;
                throw new GatewayException(statusCode, code, message, requestId);
            }

            if (!parsed)
            {
                throw new GatewayException(statusCode, "INVALID_RESPONSE",
                    "Gateway returned a response that was not valid JSON.", headerRequestId);
            }

            return root;
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new GatewayTransportException("TIMEOUT", "Gateway request timed out after 30 seconds.");
        }
        catch (HttpRequestException ex)
        {
            throw new GatewayTransportException("NETWORK_ERROR", $"Unable to reach the gateway: {ex.Message}", ex);
        }
        catch (IOException ex)
        {
            throw new GatewayTransportException("NETWORK_ERROR", $"The gateway connection was interrupted: {ex.Message}", ex);
        }
    }

    private static HttpClientHandler CreateDefaultHandler() => new()
    {
        AllowAutoRedirect = false,
        UseCookies = false
    };

    private static string? NormalizeToken(string? token)
    {
        if (string.IsNullOrWhiteSpace(token))
        {
            return null;
        }
        var trimmed = token.Trim();
        if (trimmed.Length > MaxTokenLength)
        {
            throw new ArgumentException($"Gateway token must be {MaxTokenLength} characters or fewer.", nameof(token));
        }
        if (trimmed.Any(ch => char.IsWhiteSpace(ch) || char.IsControl(ch)))
        {
            throw new ArgumentException(
                "Gateway token must be a single line without whitespace or control characters.", nameof(token));
        }
        return trimmed;
    }

    private static string RequireTaskId(string taskId)
    {
        if (string.IsNullOrWhiteSpace(taskId))
        {
            throw new ArgumentException("Task id is required.", nameof(taskId));
        }
        var trimmed = taskId.Trim();
        if (trimmed.Length > MaxTaskIdLength || trimmed.Any(char.IsControl))
        {
            throw new ArgumentException("Task id is invalid.", nameof(taskId));
        }
        return trimmed;
    }

    private static void ValidateOptionalId(string? value, string parameterName)
    {
        if (value is null)
        {
            return;
        }
        if (string.IsNullOrWhiteSpace(value) ||
            value != value.Trim() ||
            value.Length > MaxTaskIdLength ||
            value.Any(char.IsControl))
        {
            throw new ArgumentException("Identifier is invalid.", parameterName);
        }
    }

    private static string? NormalizeFilter(string? value, string parameterName)
    {
        if (value is null)
        {
            return null;
        }
        if (value.Length > 256 || value.Any(char.IsControl))
        {
            throw new ArgumentException("Filter value is invalid.", parameterName);
        }
        var trimmed = value.Trim();
        return trimmed.Length == 0 ? null : trimmed;
    }

    private static void ValidateRevision(long expectedRevision)
    {
        if (expectedRevision < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(expectedRevision),
                "Expected revision must not be negative.");
        }
    }

    private static void ValidateRange(int value, int minimum, int maximum, string parameterName)
    {
        if (value < minimum || value > maximum)
        {
            throw new ArgumentOutOfRangeException(parameterName,
                $"Value must be between {minimum} and {maximum}.");
        }
    }

    private static string NormalizeReviewSummary(string summary)
    {
        if (string.IsNullOrWhiteSpace(summary))
        {
            throw new ArgumentException("Review summary is required.", nameof(summary));
        }
        var trimmed = summary.Trim();
        if (trimmed.Length > 4000)
        {
            throw new ArgumentOutOfRangeException(nameof(summary),
                "Review summary must be 4000 characters or fewer.");
        }
        if (trimmed.Contains('\0'))
        {
            throw new ArgumentException("Review summary contains an invalid character.", nameof(summary));
        }
        return trimmed;
    }

    private static string NormalizeReviewer(string reviewer)
    {
        if (string.IsNullOrWhiteSpace(reviewer))
        {
            throw new ArgumentException("Reviewer is required.", nameof(reviewer));
        }
        var trimmed = reviewer.Trim();
        if (trimmed.Length > 120)
        {
            throw new ArgumentOutOfRangeException(nameof(reviewer),
                "Reviewer must be 120 characters or fewer.");
        }
        if (trimmed.Any(char.IsControl))
        {
            throw new ArgumentException("Reviewer must be a single line without control characters.",
                nameof(reviewer));
        }
        return trimmed;
    }

    private static string? TryGetString(JsonElement root, params string[] path)
    {
        var current = root;
        foreach (var segment in path)
        {
            if (current.ValueKind != JsonValueKind.Object || !current.TryGetProperty(segment, out current))
            {
                return null;
            }
        }
        return current.ValueKind == JsonValueKind.String ? current.GetString() : null;
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        _http.Dispose();
    }
}
