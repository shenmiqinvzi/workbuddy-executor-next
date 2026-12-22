using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;

namespace WorkBuddyNext.Desktop;

public sealed class MainForm : Form
{
    private static readonly JsonSerializerOptions IndentedJson = new() { WriteIndented = true };
    private static readonly string[] TaskStates =
    [
        "queued", "running", "waiting_input", "waiting_stop", "needs_review", "unknown",
        "accepted", "cancelled", "failed", "expired"
    ];

    private readonly TextBox _urlBox = new() { Text = "http://127.0.0.1:18765", Width = 220 };
    private readonly TextBox _tokenBox = new() { Width = 200, UseSystemPasswordChar = true };
    private readonly Button _loadTokenButton = new() { Text = "Load token…", AutoSize = true };
    private readonly Button _connectButton = new() { Text = "Connect", AutoSize = true };
    private readonly Button _refreshButton = new() { Text = "Refresh", AutoSize = true, Enabled = false };
    private readonly Button _newTaskButton = new() { Text = "New task…", AutoSize = true, Enabled = false };
    private readonly Button _modelsButton = new() { Text = "Models", AutoSize = true, Enabled = false };
    private readonly Button _workspacesButton = new() { Text = "Workspaces…", AutoSize = true, Enabled = false };
    private readonly Button _quotaButton = new() { Text = "Quota", AutoSize = true, Enabled = false };
    private readonly Button _statsButton = new() { Text = "Stats", AutoSize = true, Enabled = false };
    private readonly Button _openButton = new() { Text = "Open web workbench", AutoSize = true };

    private readonly ComboBox _stateFilter = new() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 145 };
    private readonly TextBox _searchBox = new()
    {
        Width = 240,
        PlaceholderText = "Search id, title, objective, workspace…"
    };

    private readonly Button _cancelButton = new() { Text = "Cancel task…", AutoSize = true, Enabled = false };
    private readonly Button _confirmStopButton = new() { Text = "Confirm stop…", AutoSize = true, Enabled = false };
    private readonly Button _reworkButton = new() { Text = "Rework…", AutoSize = true, Enabled = false };
    private readonly Button _resumeButton = new() { Text = "Resume with input…", AutoSize = true, Enabled = false };
    private readonly Button _reviewButton = new() { Text = "Submit review…", AutoSize = true, Enabled = false };
    private readonly Button _acceptButton = new() { Text = "Accept", AutoSize = true, Enabled = false };
    private readonly Button _exportButton = new() { Text = "Export…", AutoSize = true, Enabled = false };

    private readonly ListView _taskList = new();
    private readonly TabControl _detailTabs = new() { Dock = DockStyle.Fill };
    private readonly TextBox _summaryDetails = CreateDetailBox("Connect to a gateway and select a task.");
    private readonly TextBox _contractDetails = CreateDetailBox("No task selected.");
    private readonly TextBox _attemptDetails = CreateDetailBox("No task selected.");
    private readonly TextBox _reviewDetails = CreateDetailBox("No task selected.");
    private readonly TextBox _checkDetails = CreateDetailBox("No task selected.");
    private readonly TextBox _eventDetails = CreateDetailBox("No task selected.");
    private readonly ToolStripStatusLabel _statusLabel = new() { Text = "Not connected" };

    private readonly System.Windows.Forms.Timer _autoRefreshTimer = new() { Interval = 2000 };
    private readonly System.Windows.Forms.Timer _filterTimer = new() { Interval = 300 };

    private GatewayClient? _client;
    private JsonElement? _selectedTask;
    private bool _busy;
    private bool _suppressSelection;
    private bool _suppressFilterEvents;
    private bool _closing;
    private int _autoRefreshFailures;

    public MainForm()
    {
        Text = "WorkBuddy Executor Next — Desktop Workbench";
        MinimumSize = new Size(1100, 680);
        ClientSize = new Size(1260, 780);
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Segoe UI", 9F);
        BuildUi();
        _autoRefreshTimer.Tick += async (_, _) => await AutoRefreshAsync();
        _filterTimer.Tick += async (_, _) => await FilterRefreshAsync();
        FormClosing += (_, _) =>
        {
            _closing = true;
            _autoRefreshTimer.Stop();
            _filterTimer.Stop();
        };
        SetBusy(false);
        UpdateActionButtons();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _autoRefreshTimer.Dispose();
            _filterTimer.Dispose();
            _client?.Dispose();
        }
        base.Dispose(disposing);
    }

    private void BuildUi()
    {
        _urlBox.AccessibleName = "Gateway URL";
        _tokenBox.AccessibleName = "Gateway bearer token";
        _searchBox.AccessibleName = "Task search";

        var top = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            AutoSize = true,
            WrapContents = true,
            Padding = new Padding(8, 8, 8, 4),
            BackColor = SystemColors.ControlLightLight
        };
        top.Controls.Add(new Label { Text = "Gateway", AutoSize = true, Margin = new Padding(0, 8, 4, 0) });
        top.Controls.Add(_urlBox);
        top.Controls.Add(new Label { Text = "Token", AutoSize = true, Margin = new Padding(8, 8, 4, 0) });
        top.Controls.Add(_tokenBox);
        top.Controls.Add(_loadTokenButton);
        top.Controls.Add(_connectButton);
        top.Controls.Add(_refreshButton);
        top.Controls.Add(_newTaskButton);
        top.Controls.Add(_modelsButton);
        top.Controls.Add(_workspacesButton);
        top.Controls.Add(_quotaButton);
        top.Controls.Add(_statsButton);
        top.Controls.Add(_openButton);

        var filters = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            AutoSize = true,
            WrapContents = true,
            Padding = new Padding(8, 4, 8, 4),
            BackColor = SystemColors.Control
        };
        filters.Controls.Add(new Label { Text = "Status", AutoSize = true, Margin = new Padding(0, 8, 4, 0) });
        _stateFilter.Items.Add("All states");
        _stateFilter.Items.AddRange(TaskStates);
        _stateFilter.SelectedIndex = 0;
        filters.Controls.Add(_stateFilter);
        filters.Controls.Add(new Label { Text = "Search", AutoSize = true, Margin = new Padding(12, 8, 4, 0) });
        filters.Controls.Add(_searchBox);
        filters.Controls.Add(new Label
        {
            Text = "Auto-refresh: 2s; retries back off after connection errors. Token stays in memory.",
            AutoSize = true,
            ForeColor = SystemColors.GrayText,
            Margin = new Padding(12, 8, 0, 0)
        });

        var actions = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            AutoSize = true,
            WrapContents = true,
            Padding = new Padding(8, 4, 8, 4),
            BackColor = SystemColors.Control
        };
        actions.Controls.Add(new Label { Text = "Selected task:", AutoSize = true, Margin = new Padding(0, 8, 6, 0) });
        actions.Controls.Add(_cancelButton);
        actions.Controls.Add(_confirmStopButton);
        actions.Controls.Add(_reworkButton);
        actions.Controls.Add(_resumeButton);
        actions.Controls.Add(_reviewButton);
        actions.Controls.Add(_acceptButton);
        actions.Controls.Add(_exportButton);

        var split = new SplitContainer
        {
            Dock = DockStyle.Fill,
            Orientation = Orientation.Vertical,
            Size = new Size(1200, 600)
        };
        split.SplitterDistance = 560;
        split.Panel1MinSize = 360;
        split.Panel2MinSize = 400;

        _taskList.Dock = DockStyle.Fill;
        _taskList.View = View.Details;
        _taskList.FullRowSelect = true;
        _taskList.HideSelection = false;
        _taskList.MultiSelect = false;
        _taskList.Columns.Add("Task", 155);
        _taskList.Columns.Add("State", 95);
        _taskList.Columns.Add("Title", 195);
        _taskList.Columns.Add("Updated", 120);
        _taskList.AccessibleName = "Tasks";
        split.Panel1.Controls.Add(_taskList);

        _detailTabs.TabPages.Add(CreateDetailTab("Summary", _summaryDetails));
        _detailTabs.TabPages.Add(CreateDetailTab("Contract", _contractDetails));
        _detailTabs.TabPages.Add(CreateDetailTab("Attempts", _attemptDetails));
        _detailTabs.TabPages.Add(CreateDetailTab("Reviews", _reviewDetails));
        _detailTabs.TabPages.Add(CreateDetailTab("Checks", _checkDetails));
        _detailTabs.TabPages.Add(CreateDetailTab("Events", _eventDetails));
        split.Panel2.Controls.Add(_detailTabs);

        var status = new StatusStrip { Dock = DockStyle.Bottom };
        status.Items.Add(_statusLabel);

        Controls.Add(split);
        Controls.Add(actions);
        Controls.Add(filters);
        Controls.Add(top);
        Controls.Add(status);

        _loadTokenButton.Click += (_, _) => LoadToken();
        _connectButton.Click += async (_, _) => await RunAsync(ConnectAsync);
        _refreshButton.Click += async (_, _) => await RunAsync(RefreshTasksAsync);
        _newTaskButton.Click += async (_, _) => await RunAsync(NewTaskAsync);
        _modelsButton.Click += async (_, _) => await RunAsync(ShowModelsAsync);
        _workspacesButton.Click += async (_, _) => await RunAsync(ShowWorkspacesAsync);
        _quotaButton.Click += async (_, _) => await RunAsync(ShowQuotaAsync);
        _statsButton.Click += async (_, _) => await RunAsync(ShowStatsAsync);
        _openButton.Click += (_, _) => OpenWebWorkbench();
        _cancelButton.Click += async (_, _) => await RunAsync(CancelSelectedAsync);
        _confirmStopButton.Click += async (_, _) => await RunAsync(ConfirmStopSelectedAsync);
        _reworkButton.Click += async (_, _) => await RunAsync(ReworkSelectedAsync);
        _resumeButton.Click += async (_, _) => await RunAsync(ResumeSelectedAsync);
        _reviewButton.Click += async (_, _) => await RunAsync(SubmitReviewSelectedAsync);
        _acceptButton.Click += async (_, _) => await RunAsync(AcceptSelectedAsync);
        _exportButton.Click += async (_, _) => await RunAsync(ExportSelectedAsync);
        _taskList.SelectedIndexChanged += async (_, _) =>
        {
            if (!_suppressSelection && _client is not null)
            {
                await RunAsync(LoadSelectedAsync);
            }
        };
        _stateFilter.SelectedIndexChanged += (_, _) => ScheduleFilterRefresh();
        _searchBox.TextChanged += (_, _) => ScheduleFilterRefresh();
    }

    private static TextBox CreateDetailBox(string initialText) => new()
    {
        Dock = DockStyle.Fill,
        Multiline = true,
        ReadOnly = true,
        ScrollBars = ScrollBars.Both,
        WordWrap = false,
        Font = new Font("Consolas", 9F),
        Text = initialText
    };

    private static TabPage CreateDetailTab(string title, TextBox box)
    {
        var page = new TabPage(title);
        page.Controls.Add(box);
        return page;
    }

    private async Task RunAsync(Func<Task> action)
    {
        if (_busy || _closing)
        {
            return;
        }
        _busy = true;
        SetBusy(true);
        try
        {
            await action();
        }
        catch (GatewayTransportException ex)
        {
            SetErrorStatus($"Connection error ({ex.Code}) — use Refresh or reconnect: {ex.Message}");
            ShowError($"Connection error ({ex.Code}): {ex.Message}");
        }
        catch (GatewayException ex)
        {
            if (ex.StatusCode >= 500)
            {
                SetErrorStatus($"Gateway error — use Refresh or reconnect: {FormatGatewayError(ex)}");
            }
            ShowError(FormatGatewayError(ex));
        }
        catch (OperationCanceledException)
        {
            ShowError("The gateway request was cancelled.");
        }
        catch (Exception ex)
        {
            ShowError(ex.Message);
        }
        finally
        {
            _busy = false;
            if (!_closing && !IsDisposed)
            {
                SetBusy(false);
                UpdateActionButtons();
            }
        }
    }

    private async Task AutoRefreshAsync()
    {
        if (_closing || _client is null || _busy)
        {
            return;
        }
        _busy = true;
        SetBusy(true);
        try
        {
            await RefreshTasksAsync();
            _autoRefreshFailures = 0;
            _autoRefreshTimer.Interval = 2000;
        }
        catch (GatewayTransportException ex)
        {
            ScheduleAutoRetry(ex.Message);
        }
        catch (GatewayException ex)
        {
            if (ex.StatusCode >= 500)
            {
                ScheduleAutoRetry(FormatGatewayError(ex));
            }
            else
            {
                _autoRefreshTimer.Stop();
                SetErrorStatus($"Auto-refresh paused — {FormatGatewayError(ex)}. Use Refresh or reconnect.");
            }
        }
        catch (Exception ex)
        {
            ScheduleAutoRetry(ex.Message);
        }
        finally
        {
            _busy = false;
            if (!_closing && !IsDisposed)
            {
                SetBusy(false);
                UpdateActionButtons();
            }
        }
    }

    private void ScheduleAutoRetry(string message)
    {
        if (_closing)
        {
            return;
        }
        _autoRefreshFailures = Math.Min(_autoRefreshFailures + 1, 5);
        var seconds = Math.Min(30, 2 << (_autoRefreshFailures - 1));
        _autoRefreshTimer.Interval = seconds * 1000;
        SetErrorStatus($"Connection problem — retrying in {seconds}s: {message}");
    }

    private void SetErrorStatus(string message)
    {
        if (_closing || IsDisposed)
        {
            return;
        }
        _statusLabel.ForeColor = Color.Firebrick;
        _statusLabel.Text = message;
    }

    private void SetBusy(bool busy)
    {
        var connected = _client is not null && !_closing;
        _urlBox.Enabled = !busy;
        _tokenBox.Enabled = !busy;
        _loadTokenButton.Enabled = !busy;
        _connectButton.Enabled = !busy;
        _refreshButton.Enabled = !busy && connected;
        _newTaskButton.Enabled = !busy && connected;
        _modelsButton.Enabled = !busy && connected;
        _workspacesButton.Enabled = !busy && connected;
        _quotaButton.Enabled = !busy && connected;
        _statsButton.Enabled = !busy && connected;
        _openButton.Enabled = !busy;
        _stateFilter.Enabled = !busy;
        _searchBox.Enabled = !busy;
        _taskList.Enabled = !busy;
        if (busy)
        {
            _cancelButton.Enabled = false;
            _confirmStopButton.Enabled = false;
            _reworkButton.Enabled = false;
            _resumeButton.Enabled = false;
            _reviewButton.Enabled = false;
            _acceptButton.Enabled = false;
            _exportButton.Enabled = false;
        }
    }

    private void UpdateActionButtons()
    {
        var actions = new HashSet<string>(StringComparer.Ordinal);
        var hasTask = _client is not null && _selectedTask is { } view;
        var state = "";
        if (_selectedTask is { } selected)
        {
            state = GetString(selected, "state") ?? "";
            if (selected.TryGetProperty("allowedActions", out var array) && array.ValueKind == JsonValueKind.Array)
            {
                foreach (var action in array.EnumerateArray())
                {
                    if (action.ValueKind == JsonValueKind.String)
                    {
                        actions.Add(action.GetString() ?? "");
                    }
                }
            }
        }

        var enabled = !_busy && hasTask;
        _cancelButton.Enabled = enabled && actions.Contains("cancel");
        _confirmStopButton.Enabled = enabled && actions.Contains("confirm_stop");
        _reworkButton.Enabled = enabled && actions.Contains("rework");
        _resumeButton.Enabled = enabled && actions.Contains("resume");
        _reviewButton.Enabled = enabled && string.Equals(state, "needs_review", StringComparison.Ordinal);
        _acceptButton.Enabled = enabled && actions.Contains("accept");
        _exportButton.Enabled = enabled;
    }

    private void ShowError(string message)
    {
        if (_closing || IsDisposed)
        {
            return;
        }
        MessageBox.Show(this, message, "WorkBuddy", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    private static string FormatGatewayError(GatewayException ex)
    {
        var parts = new List<string> { ex.Message, $"HTTP {ex.StatusCode}" };
        if (!string.IsNullOrWhiteSpace(ex.Code))
        {
            parts.Add(ex.Code);
        }
        if (!string.IsNullOrWhiteSpace(ex.RequestId))
        {
            parts.Add($"request {ex.RequestId}");
        }
        return string.Join(" · ", parts);
    }

    private void LoadToken()
    {
        using var dialog = new OpenFileDialog
        {
            Title = "Choose a file containing the gateway token",
            Filter = "Token files (*.txt;*.token)|*.txt;*.token|All files (*.*)|*.*"
        };
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        try
        {
            var info = new FileInfo(dialog.FileName);
            if (info.Length > 64 * 1024)
            {
                ShowError("The token file is larger than 64 KiB; choose a file containing only the bearer token.");
                return;
            }
            _tokenBox.Text = File.ReadAllText(dialog.FileName).Trim();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.SecurityException or InvalidOperationException)
        {
            ShowError($"Could not read the token file: {ex.Message}");
        }
    }

    private async Task ConnectAsync()
    {
        var candidate = new GatewayClient(_urlBox.Text, _tokenBox.Text);
        try
        {
            await candidate.GetHealthAsync();
            // /health is public. Exercise an authenticated endpoint before replacing the live connection.
            await candidate.ListTasksAsync(new TaskListQuery { Limit = 1 });
        }
        catch
        {
            candidate.Dispose();
            throw;
        }

        _client?.Dispose();
        _client = candidate;
        _selectedTask = null;
        ClearDetails("Connected. Select a task.");
        _autoRefreshFailures = 0;
        _autoRefreshTimer.Interval = 2000;
        _autoRefreshTimer.Start();
        await RefreshTasksAsync();
    }

    private async Task RefreshTasksAsync()
    {
        var client = _client;
        if (client is null)
        {
            return;
        }

        var selectedId = _taskList.SelectedItems.Count > 0
            ? _taskList.SelectedItems[0].Tag as string
            : null;
        var stateFilter = SelectedStateFilter;
        var search = _searchBox.Text;
        var root = await client.ListTasksAsync(new TaskListQuery
        {
            State = stateFilter,
            Limit = 500,
            Offset = 0
        });

        if (!ReferenceEquals(_client, client))
        {
            return;
        }

        var matchedItems = new List<ListViewItem>();
        if (root.TryGetProperty("tasks", out var tasks) && tasks.ValueKind == JsonValueKind.Array)
        {
            foreach (var task in tasks.EnumerateArray())
            {
                if (!TaskListFilter.Matches(task, stateFilter, search))
                {
                    continue;
                }
                var id = GetString(task, "id") ?? "";
                if (string.IsNullOrWhiteSpace(id))
                {
                    continue;
                }
                var item = new ListViewItem(id)
                {
                    Tag = id,
                    SubItems =
                    {
                        GetString(task, "displayState") ?? GetString(task, "state") ?? "",
                        GetString(task, "title") ?? "",
                        FormatTimestamp(GetString(task, "updatedAt"))
                    }
                };
                item.ToolTipText = GetString(task, "objective") ?? "";
                matchedItems.Add(item);
            }
        }

        _selectedTask = null;
        _suppressSelection = true;
        _taskList.BeginUpdate();
        try
        {
            _taskList.Items.Clear();
            _taskList.Items.AddRange(matchedItems.ToArray());
        }
        finally
        {
            _taskList.EndUpdate();
            _suppressSelection = false;
        }

        var target = _taskList.Items.Cast<ListViewItem>()
            .FirstOrDefault(item => string.Equals(item.Tag as string, selectedId, StringComparison.Ordinal))
            ?? _taskList.Items.Cast<ListViewItem>().FirstOrDefault();
        if (target is not null)
        {
            target.Selected = true;
            target.Focused = true;
            target.EnsureVisible();
        }

        await LoadSelectedAsync();
        if (!ReferenceEquals(_client, client))
        {
            return;
        }

        _autoRefreshFailures = 0;
        _autoRefreshTimer.Interval = 2000;
        if (!_closing && !_autoRefreshTimer.Enabled)
        {
            _autoRefreshTimer.Start();
        }

        var total = TryGetInt(root, "total");
        var countText = total is { } serverTotal && serverTotal > _taskList.Items.Count
            ? $"{_taskList.Items.Count} shown of {serverTotal} matching"
            : $"{_taskList.Items.Count} shown";
        _statusLabel.ForeColor = SystemColors.ControlText;
        _statusLabel.Text =
            $"Connected — {countText} · updated {DateTime.Now:HH:mm:ss} · auto-refresh every 2s";
    }

    private void ScheduleFilterRefresh()
    {
        if (_suppressFilterEvents || _closing || _client is null)
        {
            return;
        }
        _filterTimer.Stop();
        _filterTimer.Start();
    }

    private async Task FilterRefreshAsync()
    {
        _filterTimer.Stop();
        if (_closing || _client is null)
        {
            return;
        }
        if (_busy)
        {
            _filterTimer.Start();
            return;
        }
        await RunAsync(RefreshTasksAsync);
    }

    private string? SelectedStateFilter =>
        _stateFilter.SelectedIndex <= 0 ? null : _stateFilter.SelectedItem as string;

    private async Task LoadSelectedAsync()
    {
        var client = _client;
        if (client is null)
        {
            return;
        }
        if (_taskList.SelectedItems.Count == 0)
        {
            _selectedTask = null;
            ClearDetails("No tasks match the current filter.");
            UpdateActionButtons();
            return;
        }

        var id = _taskList.SelectedItems[0].Tag as string;
        if (string.IsNullOrWhiteSpace(id))
        {
            _selectedTask = null;
            UpdateActionButtons();
            return;
        }

        // Drop stale actions immediately; a partial refresh must not attach actions to another task's view.
        _selectedTask = null;
        UpdateActionButtons();

        var viewTask = client.GetTaskAsync(id);
        var eventsTask = client.GetTaskEventsAsync(id, 0, 5000);
        var attemptsTask = client.GetTaskAttemptsAsync(id);
        var reviewsTask = client.GetTaskReviewsAsync(id);
        var checksTask = client.GetTaskChecksAsync(id);
        await Task.WhenAll(viewTask, eventsTask, attemptsTask, reviewsTask, checksTask);

        if (!ReferenceEquals(_client, client))
        {
            return;
        }

        var view = await viewTask;
        _selectedTask = view;
        _summaryDetails.Text = Pretty(view);
        _contractDetails.Text = view.TryGetProperty("contract", out var contract)
            ? Pretty(contract)
            : "The gateway task view did not include a contract.";
        _attemptDetails.Text = Pretty(await attemptsTask);
        _reviewDetails.Text = Pretty(await reviewsTask);
        _checkDetails.Text = Pretty(await checksTask);
        _eventDetails.Text = Pretty(await eventsTask);
        UpdateActionButtons();
    }

    private void ClearDetails(string summaryMessage)
    {
        _summaryDetails.Text = summaryMessage;
        _contractDetails.Text = "No task selected.";
        _attemptDetails.Text = "No task selected.";
        _reviewDetails.Text = "No task selected.";
        _checkDetails.Text = "No task selected.";
        _eventDetails.Text = "No task selected.";
    }

    private static string Pretty(JsonElement element) => JsonSerializer.Serialize(element, IndentedJson);

    private async Task NewTaskAsync()
    {
        if (_client is null)
        {
            return;
        }
        var models = await _client.GetModelsAsync();
        JsonElement? workspaces = null;
        string? workspaceNotice = null;
        try
        {
            workspaces = await _client.GetWorkspacesAsync();
        }
        catch (GatewayException ex) when (ex.StatusCode is 404 or 405 or 501)
        {
            workspaceNotice = "Workspace listing is unsupported by this gateway; enter the workspace path manually.";
        }

        using var dialog = new NewTaskForm(models, workspaces, workspaceNotice);
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        var created = await _client.CreateTaskAsync(dialog.Contract);
        var id = GetString(created, "id");
        if (string.IsNullOrWhiteSpace(id))
        {
            throw new InvalidOperationException("Gateway did not return the created task id.");
        }

        _suppressFilterEvents = true;
        try
        {
            _stateFilter.SelectedIndex = 0;
            _searchBox.Text = string.Empty;
        }
        finally
        {
            _suppressFilterEvents = false;
        }
        await RefreshTasksAsync();
        if (SelectTask(id))
        {
            await LoadSelectedAsync();
        }
    }

    private bool SelectTask(string id)
    {
        _suppressSelection = true;
        try
        {
            _taskList.SelectedItems.Clear();
            foreach (ListViewItem item in _taskList.Items)
            {
                if (string.Equals(item.Tag as string, id, StringComparison.Ordinal))
                {
                    item.Selected = true;
                    item.Focused = true;
                    item.EnsureVisible();
                    return true;
                }
            }
            return false;
        }
        finally
        {
            _suppressSelection = false;
        }
    }

    private async Task ShowModelsAsync()
    {
        if (_client is null)
        {
            return;
        }
        ShowJsonDialog("Configured models and pricing", await _client.GetModelsAsync());
    }

    private async Task ShowWorkspacesAsync()
    {
        if (_client is null)
        {
            return;
        }
        JsonElement root;
        try
        {
            root = await _client.GetWorkspacesAsync();
        }
        catch (GatewayException ex) when (ex.StatusCode is 404 or 405 or 501)
        {
            MessageBox.Show(this,
                "Workspace listing/binding is unsupported by this gateway. Enter the workspace path manually when creating a task.",
                "WorkBuddy", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }

        var roots = ReadStringArray(root, "roots");
        var taskWorkspaces = ReadStringArray(root, "taskWorkspaces");
        var text = new StringBuilder();
        text.AppendLine("Configured workspace roots (allowed for new tasks):");
        AppendList(text, roots);
        text.AppendLine();
        text.AppendLine("Workspaces recorded by tasks:");
        AppendList(text, taskWorkspaces);
        text.AppendLine();
        text.AppendLine("Persistent workspace binding is unsupported: this gateway exposes roots and per-task workspace selection, " +
                        "with no workspace binding endpoint. Choose a root as the workspace in New task; session/host binding is not provided.");
        using var dialog = new TextDialog("Workspaces", text.ToString());
        dialog.ShowDialog(this);
    }

    private async Task ShowQuotaAsync()
    {
        if (_client is null)
        {
            return;
        }
        ShowJsonDialog("Quota", await _client.GetQuotaAsync());
    }

    private async Task ShowStatsAsync()
    {
        if (_client is null)
        {
            return;
        }
        ShowJsonDialog("Statistics", await _client.GetStatsAsync());
    }

    private void ShowJsonDialog(string title, JsonElement root)
    {
        using var dialog = new TextDialog(title, Pretty(root));
        dialog.ShowDialog(this);
    }

    private void OpenWebWorkbench()
    {
        Uri? address;
        if (_client is not null)
        {
            address = _client.BaseAddress;
        }
        else if (!GatewayClient.TryNormalizeBaseAddress(_urlBox.Text, out address) || address is null)
        {
            ShowError("Enter a valid http(s) gateway URL. Credentials, queries, fragments and paths belong in the token field or are unsupported.");
            return;
        }

        try
        {
            // The browser gets only the validated origin. The bearer token is never placed in the URL.
            Process.Start(new ProcessStartInfo(address.AbsoluteUri) { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            ShowError(ex.Message);
        }
    }

    private bool TryGetSelectedTask(out string id, out JsonElement view)
    {
        id = "";
        view = default;
        if (_client is null || _selectedTask is not { } selected)
        {
            return false;
        }
        id = GetString(selected, "id") ?? "";
        if (string.IsNullOrWhiteSpace(id))
        {
            return false;
        }
        view = selected;
        return true;
    }

    private async Task CancelSelectedAsync()
    {
        if (_client is null || !TryGetSelectedTask(out var id, out var view))
        {
            return;
        }
        using var dialog = new ReasonForm(
            "Cancel task",
            $"Request cancellation of task {id}? Reason (optional):",
            "cancelled_from_desktop",
            "cancelled_from_desktop");
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        await _client.CancelTaskAsync(id, GetRevision(view), GetAttemptId(view), dialog.Reason);
        await RefreshTasksAsync();
    }

    private async Task ConfirmStopSelectedAsync()
    {
        if (_client is null || !TryGetSelectedTask(out var id, out var view))
        {
            return;
        }
        using var dialog = new ConfirmStopForm();
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        await _client.ConfirmStopAsync(id, GetAttemptId(view), dialog.Note);
        await RefreshTasksAsync();
    }

    private async Task ReworkSelectedAsync()
    {
        if (_client is null || !TryGetSelectedTask(out var id, out var view))
        {
            return;
        }
        using var dialog = new ReasonForm(
            "Rework task",
            $"Queue another attempt for task {id}? Reason (optional):",
            "rework_requested_from_desktop",
            "rework_requested_from_desktop");
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        await _client.ReworkTaskAsync(id, GetRevision(view), GetAttemptId(view), dialog.Reason);
        await RefreshTasksAsync();
    }

    private async Task ResumeSelectedAsync()
    {
        if (_client is null || !TryGetSelectedTask(out var id, out var view))
        {
            return;
        }
        using var dialog = new ResumeForm(id, GetAttemptId(view));
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        await _client.ResumeTaskAsync(id, GetRevision(view), GetAttemptId(view), dialog.Input);
        await RefreshTasksAsync();
    }

    private async Task SubmitReviewSelectedAsync()
    {
        if (_client is null || !TryGetSelectedTask(out var id, out var view))
        {
            return;
        }
        using var dialog = new ReviewForm(id, GetAttemptId(view));
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        await _client.SubmitReviewAsync(id, GetRevision(view), GetAttemptId(view), dialog.Verdict,
            dialog.Summary, dialog.Reviewer, dialog.Independent);
        await RefreshTasksAsync();
    }

    private async Task AcceptSelectedAsync()
    {
        if (_client is null || !TryGetSelectedTask(out var id, out var view))
        {
            return;
        }
        if (MessageBox.Show(this,
                $"Accept task {id} using its latest independent passed review and passed checks?",
                "Accept task", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK)
        {
            return;
        }
        await _client.AcceptTaskAsync(id, GetRevision(view), GetAttemptId(view));
        await RefreshTasksAsync();
    }

    private async Task ExportSelectedAsync()
    {
        if (_client is null || !TryGetSelectedTask(out var id, out _))
        {
            return;
        }
        using var dialog = new SaveFileDialog
        {
            Title = "Export task evidence",
            Filter = "JSON files (*.json)|*.json|All files (*.*)|*.*",
            DefaultExt = "json",
            AddExtension = true,
            OverwritePrompt = true,
            FileName = $"wbx-{SanitizeFileName(id)}.json"
        };
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }

        var exported = await _client.ExportTaskAsync(id);
        await File.WriteAllTextAsync(dialog.FileName, Pretty(exported), new UTF8Encoding(false));
        MessageBox.Show(this, $"Task {id} exported to:\n{dialog.FileName}", "WorkBuddy",
            MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private static string SanitizeFileName(string value)
    {
        var invalid = Path.GetInvalidFileNameChars();
        var chars = value.Trim().Select(ch => invalid.Contains(ch) || char.IsControl(ch) ? '_' : ch).ToArray();
        var result = new string(chars);
        if (string.IsNullOrWhiteSpace(result))
        {
            result = "task";
        }
        return result.Length > 100 ? result[..100] : result;
    }

    private static List<string> ReadStringArray(JsonElement root, string property)
    {
        var result = new List<string>();
        if (root.ValueKind != JsonValueKind.Object ||
            !root.TryGetProperty(property, out var array) ||
            array.ValueKind != JsonValueKind.Array)
        {
            return result;
        }
        foreach (var item in array.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(item.GetString()))
            {
                result.Add(item.GetString()!);
            }
        }
        return result;
    }

    private static void AppendList(StringBuilder text, List<string> values)
    {
        if (values.Count == 0)
        {
            text.AppendLine("  (none)");
            return;
        }
        foreach (var value in values)
        {
            text.Append("  - ").AppendLine(value);
        }
    }

    private static string FormatTimestamp(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return "";
        }
        return DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind,
            out var parsed)
            ? parsed.ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss")
            : value;
    }

    private static int? TryGetInt(JsonElement element, string property)
    {
        if (element.ValueKind == JsonValueKind.Object &&
            element.TryGetProperty(property, out var value) &&
            value.ValueKind == JsonValueKind.Number &&
            value.TryGetInt32(out var result))
        {
            return result;
        }
        return null;
    }

    private static string? GetString(JsonElement element, string property)
    {
        if (element.ValueKind != JsonValueKind.Object ||
            !element.TryGetProperty(property, out var value))
        {
            return null;
        }
        return value.ValueKind switch
        {
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => value.GetRawText(),
            _ => null
        };
    }

    private static long GetRevision(JsonElement view)
    {
        if (view.TryGetProperty("revision", out var revision) && revision.ValueKind == JsonValueKind.Number)
        {
            return revision.GetInt64();
        }
        return 0;
    }

    private static string? GetAttemptId(JsonElement view)
    {
        if (view.TryGetProperty("currentAttempt", out var attempt) &&
            attempt.ValueKind == JsonValueKind.Object &&
            attempt.TryGetProperty("id", out var id) &&
            id.ValueKind == JsonValueKind.String)
        {
            return id.GetString();
        }
        return null;
    }
}
