using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace WorkBuddyNext.Desktop;

public sealed class GatewayException : Exception
{
    public int StatusCode { get; }
    public string? Code { get; }

    public GatewayException(int statusCode, string? code, string message) : base(message)
    {
        StatusCode = statusCode;
        Code = code;
    }
}

/// <summary>
/// Small, dependency-free client for the local WorkBuddy Executor HTTP API.
/// It intentionally sends the bearer token explicitly; no ambient browser session is used.
/// </summary>
public sealed class GatewayClient : IDisposable
{
    private readonly HttpClient _http;
    private readonly string _baseUrl;
    private readonly string? _token;

    public GatewayClient(string baseUrl, string? token = null, HttpMessageHandler? handler = null)
    {
        if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            throw new ArgumentException("Gateway URL must be an absolute http(s) URL.", nameof(baseUrl));
        }

        _baseUrl = baseUrl.TrimEnd('/');
        _token = string.IsNullOrWhiteSpace(token) ? null : token.Trim();
        _http = new HttpClient(handler ?? new HttpClientHandler())
        {
            BaseAddress = new Uri(_baseUrl + "/"),
            Timeout = TimeSpan.FromSeconds(30)
        };
        _http.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    }

    public async Task<JsonElement> GetHealthAsync(CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, "/health", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> ListTasksAsync(int limit = 100, CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, $"/workbench/v1/tasks?limit={limit}", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> GetTaskAsync(string taskId, CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, $"/workbench/v1/tasks/{Uri.EscapeDataString(taskId)}", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> GetModelsAsync(CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, "/workbench/v1/models", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> GetQuotaAsync(CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, "/workbench/v1/quota", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> GetStatsAsync(CancellationToken cancellationToken = default)
        => await SendAsync(HttpMethod.Get, "/workbench/v1/stats", null, cancellationToken).ConfigureAwait(false);

    public async Task<JsonElement> CreateTaskAsync(IDictionary<string, object?> contract, CancellationToken cancellationToken = default)
    {
        var payload = new Dictionary<string, object?>
        {
            ["operationId"] = Guid.NewGuid().ToString("N"),
            ["contract"] = contract
        };
        return await SendAsync(HttpMethod.Post, "/workbench/v1/tasks", payload, cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> CancelTaskAsync(string taskId, long expectedRevision, string? attemptId,
        string reason = "cancelled_from_desktop", CancellationToken cancellationToken = default)
    {
        var payload = new Dictionary<string, object?>
        {
            ["operationId"] = Guid.NewGuid().ToString("N"),
            ["expectedRevision"] = expectedRevision,
            ["expectedAttemptId"] = attemptId,
            ["reason"] = reason
        };
        return await SendAsync(HttpMethod.Post, $"/workbench/v1/tasks/{Uri.EscapeDataString(taskId)}/cancel", payload, cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> ConfirmStopAsync(string taskId, string? attemptId, string note,
        CancellationToken cancellationToken = default)
    {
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
        return await SendAsync(HttpMethod.Post, $"/workbench/v1/tasks/{Uri.EscapeDataString(taskId)}/confirm-stop", payload, cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> ReworkTaskAsync(string taskId, long expectedRevision, string? attemptId,
        string reason = "rework_requested_from_desktop", CancellationToken cancellationToken = default)
    {
        var payload = new Dictionary<string, object?>
        {
            ["operationId"] = Guid.NewGuid().ToString("N"),
            ["expectedRevision"] = expectedRevision,
            ["expectedAttemptId"] = attemptId,
            ["reason"] = reason
        };
        return await SendAsync(HttpMethod.Post, $"/workbench/v1/tasks/{Uri.EscapeDataString(taskId)}/rework", payload, cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonElement> AcceptTaskAsync(string taskId, long expectedRevision, string? attemptId,
        string? reviewId = null, CancellationToken cancellationToken = default)
    {
        var payload = new Dictionary<string, object?>
        {
            ["operationId"] = Guid.NewGuid().ToString("N"),
            ["expectedRevision"] = expectedRevision,
            ["expectedAttemptId"] = attemptId,
            ["reviewId"] = reviewId
        };
        return await SendAsync(HttpMethod.Post, $"/workbench/v1/tasks/{Uri.EscapeDataString(taskId)}/accept", payload, cancellationToken).ConfigureAwait(false);
    }

    private async Task<JsonElement> SendAsync(HttpMethod method, string path, object? payload,
        CancellationToken cancellationToken)
    {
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

        using var response = await _http.SendAsync(request, cancellationToken).ConfigureAwait(false);
        var text = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        JsonElement root = default;
        if (!string.IsNullOrWhiteSpace(text))
        {
            try
            {
                using var document = JsonDocument.Parse(text);
                root = document.RootElement.Clone();
            }
            catch (JsonException)
            {
                root = default;
            }
        }

        if (!response.IsSuccessStatusCode)
        {
            var code = TryGetString(root, "error", "code");
            var message = TryGetString(root, "error", "message")
                ?? TryGetString(root, "message")
                ?? $"Gateway returned HTTP {(int)response.StatusCode}";
            throw new GatewayException((int)response.StatusCode, code, message);
        }

        return root;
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

    public void Dispose() => _http.Dispose();
}
