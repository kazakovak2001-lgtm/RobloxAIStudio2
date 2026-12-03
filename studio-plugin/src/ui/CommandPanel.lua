--[[
  CommandPanel — Minimal plugin UI for Studio integration.
]]

local Config = require(script.Parent.Parent.core.Config)

local CommandPanel = {}
CommandPanel.__index = CommandPanel

function CommandPanel.new(plugin, connManager, syncManager, events, errors)
    local self = setmetatable({}, CommandPanel)
    self._plugin = plugin
    self._conn = connManager
    self._sync = syncManager
    self._events = events
    self._errors = errors
    self._widget = nil
    self._elements = {}
    self:_build()
    if self._events then
        self:_bindEvents()
    end
    return self
end

local COLORS = {
    bg = Color3.fromRGB(20, 20, 30),
    card = Color3.fromRGB(30, 30, 44),
    text = Color3.fromRGB(225, 225, 240),
    muted = Color3.fromRGB(140, 140, 165),
    accent = Color3.fromRGB(110, 90, 255),
}

function CommandPanel:_build()
    local info = DockWidgetPluginGuiInfo.new(Enum.InitialDockState.Right, false, false, 300, 460, 240, 300)
    self._widget = self._plugin:CreateDockWidgetPluginGui("AIStudioAlpha", info)
    self._widget.Title = "AI Studio"

    local root = Instance.new("ScrollingFrame")
    root.Size = UDim2.fromScale(1, 1)
    root.BackgroundColor3 = COLORS.bg
    root.BorderSizePixel = 0
    root.ScrollBarThickness = 4
    root.AutomaticCanvasSize = Enum.AutomaticSize.Y
    root.CanvasSize = UDim2.new()
    root.Parent = self._widget

    local layout = Instance.new("UIListLayout")
    layout.Padding = UDim.new(0, 8)
    layout.SortOrder = Enum.SortOrder.LayoutOrder
    layout.Parent = root
    self:_pad(root, 10)

    local savedProjectId = self._plugin:GetSetting("AIStudioProjectId")
    local defaultProjectId = type(savedProjectId) == "string" and savedProjectId or ""
    local savedApiKey = self._plugin:GetSetting("AIStudioApiKey")
    self._savedApiKey = type(savedApiKey) == "string" and savedApiKey or ""

    self:_label(root, "AI Studio  ·  v" .. Config.PLUGIN_VERSION, 15, 0)

    -- Status banner: dot + state text, tinted by the current state.
    local banner = Instance.new("Frame")
    banner.Size = UDim2.new(1, 0, 0, 34)
    banner.BackgroundColor3 = COLORS.card
    banner.BorderSizePixel = 0
    banner.LayoutOrder = 1
    banner.Parent = root
    self:_corner(banner, 6)
    local dot = Instance.new("Frame")
    dot.Size = UDim2.fromOffset(10, 10)
    dot.Position = UDim2.new(0, 12, 0.5, -5)
    dot.BackgroundColor3 = COLORS.muted
    dot.BorderSizePixel = 0
    dot.Parent = banner
    self:_corner(dot, 5)
    local statusLabel = self:_label(banner, "Disconnected", 12, 0)
    statusLabel.Size = UDim2.new(1, -34, 1, 0)
    statusLabel.Position = UDim2.fromOffset(30, 0)
    self._elements.banner = banner
    self._elements.statusDot = dot
    self._elements.statusLabel = statusLabel

    -- Paired project card.
    local frame = self:_card(root, "Paired project", 2)
    self._elements.projectInput = self:_textBox(frame, "Project ID", defaultProjectId, 2)
    local apiKeyPlaceholder = "Paste Studio API key (input hidden)"
    if self._savedApiKey ~= "" then
        apiKeyPlaceholder = "Studio API key saved (paste to replace)"
    end
    self._elements.apiKeyInput = self:_secretTextBox(frame, apiKeyPlaceholder, 3)
    self._elements.sessionLabel = self:_label(frame, "Session: —", 11, 4)
    self._elements.sessionLabel.TextColor3 = COLORS.muted
    local buttonRow = Instance.new("Frame")
    buttonRow.Size = UDim2.new(1, 0, 0, 28)
    buttonRow.BackgroundTransparency = 1
    buttonRow.LayoutOrder = 5
    buttonRow.Parent = frame
    local rowLayout = Instance.new("UIListLayout")
    rowLayout.FillDirection = Enum.FillDirection.Horizontal
    rowLayout.Padding = UDim.new(0, 6)
    rowLayout.Parent = buttonRow
    local connectBtn = self:_btn(buttonRow, "Connect", 1, function() self:_onConnect() end)
    connectBtn.Size = UDim2.new(0.5, -3, 1, 0)
    local disconnectBtn = self:_btn(buttonRow, "Disconnect", 2, function() self:_onDisconnect() end)
    disconnectBtn.Size = UDim2.new(0.5, -3, 1, 0)

    -- One primary action.
    local syncBtn = self:_btn(root, "Sync Export Queue", 3, function() self:_onSync() end)
    syncBtn.Size = UDim2.new(1, 0, 0, 34)
    syncBtn.BackgroundColor3 = COLORS.accent
    syncBtn.TextColor3 = Color3.fromRGB(255, 255, 255)
    self._elements.syncLabel = self:_label(root, "Import: Waiting", 11, 4)
    self._elements.syncLabel.TextColor3 = COLORS.muted

    -- Mini error log (replaces the old "Show Errors" print-to-output button).
    local logCard = self:_card(root, "Recent errors", 5)
    self._elements.logLabel = self:_label(logCard, "No errors", 11, 1)
    self._elements.logLabel.TextColor3 = COLORS.muted
    self._elements.logLabel.TextWrapped = true
    self._elements.logLabel.TextTruncate = Enum.TextTruncate.None
    self._elements.logLabel.AutomaticSize = Enum.AutomaticSize.Y
    self._elements.logLabel.Size = UDim2.new(1, 0, 0, 0)
    self:_refreshLog()
end

function CommandPanel:_onConnect()
    local enteredApiKey = self._elements.apiKeyInput.Text:match("^%s*(.-)%s*$") or ""
    self._elements.apiKeyInput.Text = ""
    local projectId = self._elements.projectInput.Text
    projectId = projectId:match("^%s*(.-)%s*$") or ""
    if projectId == "" then
        self:_updateStatus("Project ID required", Color3.fromRGB(255, 100, 100))
        return
    end

    self._plugin:SetSetting("AIStudioProjectId", projectId)
    local apiKey = enteredApiKey ~= "" and enteredApiKey or self._savedApiKey
    if apiKey == "" then
        self:_updateStatus("Studio API key required", Color3.fromRGB(255, 100, 100))
        return
    end
    if enteredApiKey ~= "" then
        self._plugin:SetSetting("AIStudioApiKey", enteredApiKey)
        self._savedApiKey = enteredApiKey
        self._elements.apiKeyInput.PlaceholderText = "Studio API key saved (paste to replace)"
    end
    self:_updateStatus("Connecting...", Color3.fromRGB(255, 200, 100))
    task.spawn(function()
        if self._conn:connect(projectId, apiKey) then
            self:_updateStatus("Connected", Color3.fromRGB(100, 255, 100))
            self._elements.syncLabel.Text = "Import: Waiting for export"
        else
            self:_updateStatus("Connection Failed", Color3.fromRGB(255, 100, 100))
        end
    end)
end

function CommandPanel:_onSync()
    if not self._conn:isConnected() then
        self:_updateStatus("Connect first", Color3.fromRGB(255, 100, 100))
        return
    end
    self._elements.syncLabel.Text = "Import: Checking queue..."
    task.spawn(function()
        local ok = self._sync:syncProject(self._conn:getProjectId() or "default")
        if not ok then
            self._elements.syncLabel.Text = "Import: Check failed"
        end
    end)
end

function CommandPanel:_onDisconnect()
    self._conn:disconnect()
end

function CommandPanel:_refreshLog()
    local label = self._elements.logLabel
    if not label then
        return
    end
    local errors = self._errors and self._errors:getErrors() or {}
    if #errors == 0 then
        label.Text = "No errors"
        return
    end
    local lines = {}
    for i = math.max(1, #errors - 2), #errors do
        table.insert(lines, "• " .. tostring(errors[i].message))
    end
    label.Text = table.concat(lines, "\n")
end

function CommandPanel:_updateStatus(text, color)
    self._elements.statusLabel.Text = text
    self._elements.statusLabel.TextColor3 = color
    if self._elements.statusDot then
        self._elements.statusDot.BackgroundColor3 = color
    end
    self:_refreshLog()
end

function CommandPanel:_bindEvents()
    self._events:on("STUDIO_CONNECTED", function(payload)
        self:_updateStatus("Connected", Color3.fromRGB(100, 255, 100))
        self._elements.sessionLabel.Text = "Session: " .. (payload.sessionId or "—"):sub(1, 16)
        self._elements.syncLabel.Text = "Import: Waiting for export"
    end)

    self._events:on("STUDIO_DISCONNECTED", function()
        self:_updateStatus("Disconnected", Color3.fromRGB(150, 150, 150))
        self._elements.sessionLabel.Text = "Session: —"
        self._elements.syncLabel.Text = "Import: Waiting"
    end)

    self._events:on("COMMAND_RECEIVED", function(payload)
        self._elements.syncLabel.Text = "Import: Command " .. (payload.commandId or "received")
    end)

    self._events:on("COMMAND_ACKNOWLEDGED", function()
        self._elements.syncLabel.Text = "Import: Applying artifacts..."
    end)

    self._events:on("COMMAND_QUEUE_EMPTY", function()
        if self._conn:isConnected() then
            self._elements.syncLabel.Text = "Import: Waiting for export"
        end
    end)

    self._events:on("PROJECT_SYNC_COMPLETED", function(payload)
        self:_updateStatus("Verified", Color3.fromRGB(100, 255, 100))
        self._elements.syncLabel.Text = string.format(
            "Verified: %s (%d artifacts)",
            os.date("%H:%M:%S"),
            payload.artifactCount or 0
        )
    end)

    self._events:on("PROJECT_SYNC_FAILED", function(payload)
        self:_updateStatus("Import Failed", Color3.fromRGB(255, 100, 100))
        self._elements.syncLabel.Text = "Import: " .. (payload.error or "Failed")
        self:_refreshLog()
    end)

    self._events:on("RECONNECTING", function(payload)
        self:_updateStatus("Reconnecting (" .. payload.attempt .. ")...", Color3.fromRGB(255, 200, 100))
    end)

    self._events:on("CONNECTION_FAILED", function(payload)
        self:_updateStatus("Failed: " .. (payload.error or ""), Color3.fromRGB(255, 100, 100))
    end)
end

function CommandPanel:show()
    self._widget.Enabled = true
end

function CommandPanel:hide()
    self._widget.Enabled = false
end

function CommandPanel:toggle()
    self._widget.Enabled = not self._widget.Enabled
end

function CommandPanel:destroy()
    if self._widget then self._widget:Destroy() end
end

function CommandPanel:_corner(instance, radius)
    local corner = Instance.new("UICorner")
    corner.CornerRadius = UDim.new(0, radius)
    corner.Parent = instance
end

function CommandPanel:_pad(instance, amount)
    local pad = Instance.new("UIPadding")
    pad.PaddingTop = UDim.new(0, amount)
    pad.PaddingBottom = UDim.new(0, amount)
    pad.PaddingLeft = UDim.new(0, amount)
    pad.PaddingRight = UDim.new(0, amount)
    pad.Parent = instance
end

function CommandPanel:_card(parent, title, order)
    local card = Instance.new("Frame")
    card.Size = UDim2.new(1, 0, 0, 0)
    card.AutomaticSize = Enum.AutomaticSize.Y
    card.BackgroundColor3 = COLORS.card
    card.BorderSizePixel = 0
    card.LayoutOrder = order
    card.Parent = parent
    self:_corner(card, 6)
    self:_pad(card, 10)
    local list = Instance.new("UIListLayout")
    list.Padding = UDim.new(0, 6)
    list.SortOrder = Enum.SortOrder.LayoutOrder
    list.Parent = card
    local heading = self:_label(card, string.upper(title), 10, 0)
    heading.TextColor3 = COLORS.muted
    return card
end

function CommandPanel:_label(parent, text, size, order)
    local label = Instance.new("TextLabel")
    label.Size = UDim2.new(1, 0, 0, size + 8)
    label.BackgroundTransparency = 1
    label.Text = text
    label.TextSize = size
    label.TextColor3 = COLORS.text
    label.Font = Enum.Font.GothamMedium
    label.TextXAlignment = Enum.TextXAlignment.Left
    label.TextTruncate = Enum.TextTruncate.AtEnd
    label.LayoutOrder = order
    label.Parent = parent
    return label
end

function CommandPanel:_textBox(parent, placeholder, text, order)
    local input = Instance.new("TextBox")
    input.Size = UDim2.new(1, 0, 0, 30)
    input.BackgroundColor3 = Color3.fromRGB(42, 42, 60)
    input.TextColor3 = Color3.fromRGB(225, 225, 240)
    input.PlaceholderColor3 = Color3.fromRGB(125, 125, 145)
    input.PlaceholderText = placeholder
    input.Text = text
    input.ClearTextOnFocus = false
    input.TextSize = 12
    input.Font = Enum.Font.Code
    input.TextXAlignment = Enum.TextXAlignment.Left
    input.LayoutOrder = order
    input.Parent = parent
    local corner = Instance.new("UICorner")
    corner.CornerRadius = UDim.new(0, 5)
    corner.Parent = input
    return input
end

function CommandPanel:_secretTextBox(parent, placeholder, order)
    local input = self:_textBox(parent, placeholder, "", order)
    input.TextTransparency = 1
    return input
end

function CommandPanel:_btn(parent, text, order, callback)
    local button = Instance.new("TextButton")
    button.Size = UDim2.new(1, 0, 0, 28)
    button.BackgroundColor3 = Color3.fromRGB(50, 50, 70)
    button.TextColor3 = Color3.fromRGB(210, 210, 240)
    button.Text = text
    button.TextSize = 12
    button.Font = Enum.Font.GothamMedium
    button.LayoutOrder = order
    button.Parent = parent
    local corner = Instance.new("UICorner")
    corner.CornerRadius = UDim.new(0, 5)
    corner.Parent = button
    button.MouseButton1Click:Connect(callback)
    return button
end

return CommandPanel
