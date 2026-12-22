using System.Diagnostics;
using System.Text.Json;

namespace WorkBuddyNext.Desktop;

public sealed class MainForm : Form
{
    private static readonly JsonSerializerOptions IndentedJson = new() { WriteIndented = true };

    private readonly TextBox _urlBox = new() { Text = "http://127.0.0.1:18765", Width = 230 };
    private readonly TextBox _tokenBox = new() { Width = 220, UseSystemPasswordChar = true };
    private readonly Button _loadTokenButton = new() { Text = "Load token…", AutoSize = true };
    private readonly Button _connectButton = new() { Text = "Connect", AutoSize = true };
    private readonly Button _refreshButton = new() { Text = "Refresh", AutoSize = true, Enabled = false };
    private readonly Button _newTaskButton = new() { Text = "New task…", AutoSize = true, Enabled = false };
    private readonly Button _modelsButton = new() { Text = "Models", AutoSize = true, Enabled = false };
    private readonly Button _quotaButton = new() { Text = "Quota", AutoSize = true, Enabled = false };
    private readonly Button _statsButton = new() { Text = "Stats", AutoSize = true, Enabled = false };
    private readonly Button _openButton = new() { Text = "Open web workbench", AutoSize = true, Enabled = false };

    private readonly Button _cancelButton = new() { Text = "Cancel task", AutoSize = true, Enabled = false };
    private readonly Button _confirmStopButton = new() { Text = "Confirm stop…", AutoSize = true, Enabled = false };
    private readonly Button _reworkButton = new() { Text = "Rework", AutoSize = true, Enabled = false };
    private readonly Button _acceptButton = new() { Text = "Accept", AutoSize = true, Enabled = false };

    private readonly ListView _taskList = new();
    private readonly TextBox _details = new();
    private readonly ToolStripStatusLabel _statusLabel = new() { Text = "Not connected" };

    private GatewayClient? _client;
    private JsonElement? _selectedTask;
    private bool _busy;
    private bool _suppressSelection;

    public MainForm()
    {
        Text = "WorkBuddy Executor Next — Desktop Workbench";
        MinimumSize = new Size(1000, 650);
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Segoe UI", 9F);
        BuildUi();
        FormClosing += (_, _) => _client?.Dispose();
    }

    private void BuildUi()
    {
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
        top.Controls.Add(_quotaButton);
        top.Controls.Add(_statsButton);
        top.Controls.Add(_openButton);

        var actions = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            AutoSize = true,
            Padding = new Padding(8, 4, 8, 4),
            BackColor = SystemColors.Control
        };
        actions.Controls.Add(new Label { Text = "Selected task:", AutoSize = true, Margin = new Padding(0, 8, 6, 0) });
        actions.Controls.Add(_cancelButton);
        actions.Controls.Add(_confirmStopButton);
        actions.Controls.Add(_reworkButton);
        actions.Controls.Add(_acceptButton);

        var split = new SplitContainer
        {
            Dock = DockStyle.Fill,
            Orientation = Orientation.Vertical,
            SplitterDistance = 400,
            Panel1MinSize = 300,
            Panel2MinSize = 400
        };
        _taskList.Dock = DockStyle.Fill;
        _taskList.View = View.Details;
        _taskList.FullRowSelect = true;
        _taskList.HideSelection = false;
        _taskList.MultiSelect = false;
        _taskList.Columns.Add("Task", 210);
        _taskList.Columns.Add("State", 110);
        _taskList.Columns.Add("Title", 320);
        split.Panel1.Controls.Add(_taskList);

        _details.Dock = DockStyle.Fill;
        _details.Multiline = true;
        _details.ReadOnly = true;
        _details.ScrollBars = ScrollBars.Both;
        _details.WordWrap = false;
        _details.Font = new Font("Consolas", 9F);
        _details.Text = "Connect to a gateway and select a task.";
        split.Panel2.Controls.Add(_details);

        var status = new StatusStrip { Dock = DockStyle.Bottom };
        status.Items.Add(_statusLabel);

        Controls.Add(split);
        Controls.Add(actions);
        Controls.Add(top);
        Controls.Add(status);

        _loadTokenButton.Click += (_, _) => LoadToken();
        _connectButton.Click += async (_, _) => await RunAsync(ConnectAsync);
        _refreshButton.Click += async (_, _) => await RunAsync(RefreshAsync);
        _newTaskButton.Click += async (_, _) => await RunAsync(NewTaskAsync);
        _modelsButton.Click += async (_, _) => await RunAsync(ShowModelsAsync);
        _quotaButton.Click += async (_, _) => await RunAsync(ShowQuotaAsync);
        _statsButton.Click += async (_, _) => await RunAsync(ShowStatsAsync);
        _openButton.Click += (_, _) => OpenWebWorkbench();
        _cancelButton.Click += async (_, _) => await RunAsync(CancelSelectedAsync);
        _confirmStopButton.Click += async (_, _) => await RunAsync(ConfirmStopSelectedAsync);
        _reworkButton.Click += async (_, _) => await RunAsync(ReworkSelectedAsync);
        _acceptButton.Click += async (_, _) => await RunAsync(AcceptSelectedAsync);
        _taskList.SelectedIndexChanged += async (_, _) =>
        {
            if (!_suppressSelection && _client is not null)
            {
                await RunAsync(LoadSelectedAsync);
            }
        };
    }

    private async Task RunAsync(Func<Task> action)
    {
        if (_busy)
        {
            return;
        }
        _busy = true;
        SetBusy(true);
        try
        {
            await action();
        }
        catch (GatewayException ex)
        {
            ShowError($"{ex.Message} (HTTP {ex.StatusCode}{(ex.Code is null ? "" : $", {ex.Code}")})");
        }
        catch (Exception ex)
        {
            ShowError(ex.Message);
        }
        finally
        {
            _busy = false;
            SetBusy(false);
            UpdateActionButtons();
        }
    }

    private void SetBusy(bool busy)
    {
        var connected = _client is not null;
        _loadTokenButton.Enabled = !busy;
        _connectButton.Enabled = !busy;
        _refreshButton.Enabled = !busy && connected;
        _newTaskButton.Enabled = !busy && connected;
        _modelsButton.Enabled = !busy && connected;
        _quotaButton.Enabled = !busy && connected;
        _statsButton.Enabled = !busy && connected;
        _openButton.Enabled = !busy;
        if (busy)
        {
            _cancelButton.Enabled = false;
            _confirmStopButton.Enabled = false;
            _reworkButton.Enabled = false;
            _acceptButton.Enabled = false;
        }
    }

    private void ShowError(string message)
    {
        MessageBox.Show(this, message, "WorkBuddy", MessageBoxButtons.OK, MessageBoxIcon.Warning);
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
        _tokenBox.Text = File.ReadAllText(dialog.FileName).Trim();
    }

    private async Task ConnectAsync()
    {
        var url = _urlBox.Text.Trim();
        if (string.IsNullOrWhiteSpace(url))
        {
            throw new InvalidOperationException("Enter the gateway URL.");
        }

        var candidate = new GatewayClient(url, _tokenBox.Text);
        try
        {
            var health = await candidate.GetHealthAsync();
            _client?.Dispose();
            _client = candidate;
            _selectedTask = null;
            _details.Text = "Connected. Select a task.";
            _statusLabel.Text = $"Connected — {GetString(health, "service") ?? "gateway"} {GetString(health, "version") ?? ""}".Trim();
            await RefreshTasksAsync();
        }
        catch
        {
            candidate.Dispose();
            throw;
        }
    }

    private async Task RefreshAsync()
    {
        await RefreshTasksAsync();
    }

    private async Task RefreshTasksAsync()
    {
        if (_client is null)
        {
            return;
        }
        var selectedId = _taskList.SelectedItems.Count > 0 ? _taskList.SelectedItems[0].Tag as string : null;
        var root = await _client.ListTasksAsync();
        _suppressSelection = true;
        _taskList.BeginUpdate();
        try
        {
            _taskList.Items.Clear();
            if (root.TryGetProperty("tasks", out var tasks) && tasks.ValueKind == JsonValueKind.Array)
            {
                foreach (var task in tasks.EnumerateArray())
                {
                    var id = GetString(task, "id") ?? "";
                    var item = new ListViewItem(id)
                    {
                        Tag = id,
                        SubItems = { GetString(task, "state") ?? "", GetString(task, "title") ?? "" }
                    };
                    _taskList.Items.Add(item);
                }
            }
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
        _statusLabel.Text = $"Connected — {_taskList.Items.Count} task(s)";
        await LoadSelectedAsync();
    }

    private async Task LoadSelectedAsync()
    {
        if (_client is null)
        {
            return;
        }
        if (_taskList.SelectedItems.Count == 0)
        {
            _selectedTask = null;
            _details.Text = "No task selected.";
            UpdateActionButtons();
            return;
        }
        var id = _taskList.SelectedItems[0].Tag as string;
        if (string.IsNullOrWhiteSpace(id))
        {
            return;
        }
        var view = await _client.GetTaskAsync(id);
        _selectedTask = view;
        _details.Text = JsonSerializer.Serialize(view, IndentedJson);
        UpdateActionButtons();
    }

    private void UpdateActionButtons()
    {
        var actions = new HashSet<string>(StringComparer.Ordinal);
        if (_selectedTask is { } view &&
            view.TryGetProperty("allowedActions", out var array) &&
            array.ValueKind == JsonValueKind.Array)
        {
            foreach (var action in array.EnumerateArray())
            {
                if (action.ValueKind == JsonValueKind.String)
                {
                    actions.Add(action.GetString() ?? "");
                }
            }
        }
        _cancelButton.Enabled = !_busy && actions.Contains("cancel");
        _confirmStopButton.Enabled = !_busy && actions.Contains("confirm_stop");
        _reworkButton.Enabled = !_busy && actions.Contains("rework");
        _acceptButton.Enabled = !_busy && actions.Contains("accept");
    }

    private async Task NewTaskAsync()
    {
        if (_client is null)
        {
            return;
        }
        var models = await _client.GetModelsAsync();
        using var dialog = new NewTaskForm(models);
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        var created = await _client.CreateTaskAsync(dialog.Contract);
        var id = GetString(created, "id");
        await RefreshTasksAsync();
        if (!string.IsNullOrWhiteSpace(id))
        {
            SelectTask(id);
            await LoadSelectedAsync();
        }
    }

    private void SelectTask(string id)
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
                    break;
                }
            }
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
        using var dialog = new TextDialog(title, JsonSerializer.Serialize(root, IndentedJson));
        dialog.ShowDialog(this);
    }

    private void OpenWebWorkbench()
    {
        var url = _urlBox.Text.Trim();
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            ShowError(ex.Message);
        }
    }

    private async Task CancelSelectedAsync()
    {
        if (_client is null || _selectedTask is not { } view)
        {
            return;
        }
        var id = GetString(view, "id") ?? "";
        if (MessageBox.Show(this, $"Request cancellation of task {id}?", "Cancel task",
                MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK)
        {
            return;
        }
        await _client.CancelTaskAsync(id, GetRevision(view), GetAttemptId(view));
        await RefreshTasksAsync();
        SelectTask(id);
        await LoadSelectedAsync();
    }

    private async Task ConfirmStopSelectedAsync()
    {
        if (_client is null || _selectedTask is not { } view)
        {
            return;
        }
        var id = GetString(view, "id") ?? "";
        using var dialog = new ConfirmStopForm();
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        await _client.ConfirmStopAsync(id, GetAttemptId(view), dialog.Note);
        await RefreshTasksAsync();
        SelectTask(id);
        await LoadSelectedAsync();
    }

    private async Task ReworkSelectedAsync()
    {
        if (_client is null || _selectedTask is not { } view)
        {
            return;
        }
        var id = GetString(view, "id") ?? "";
        if (MessageBox.Show(this, $"Queue another attempt for task {id}?", "Rework",
                MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK)
        {
            return;
        }
        await _client.ReworkTaskAsync(id, GetRevision(view), GetAttemptId(view));
        await RefreshTasksAsync();
        SelectTask(id);
        await LoadSelectedAsync();
    }

    private async Task AcceptSelectedAsync()
    {
        if (_client is null || _selectedTask is not { } view)
        {
            return;
        }
        var id = GetString(view, "id") ?? "";
        if (MessageBox.Show(this, $"Accept task {id} using its latest independent review and passed checks?",
                "Accept task", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK)
        {
            return;
        }
        await _client.AcceptTaskAsync(id, GetRevision(view), GetAttemptId(view));
        await RefreshTasksAsync();
        SelectTask(id);
        await LoadSelectedAsync();
    }

    private static string? GetString(JsonElement element, string property)
    {
        if (!element.TryGetProperty(property, out var value))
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
