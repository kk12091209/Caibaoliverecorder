using System;
using System.Collections;
using System.IO.Pipelines;
using System.Net;
#if NET8_0_OR_GREATER
using System.Net.Http;
#endif
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api.Http;
using BililiveRecorder.Core.Config;
using Nerdbank.Streams;

namespace BililiveRecorder.Core.Api.Danmaku
{
#if NET8_0_OR_GREATER
    internal sealed class DanmakuGatewayUnavailableException : HttpRequestException
    {
        internal DanmakuGatewayUnavailableException(HttpStatusCode status, WebSocketException error)
            : base("弹幕网关暂时不可用。", error, status) { }
    }
#endif

    internal class DanmakuTransportWebSocket : IDanmakuTransport
    {
        private readonly ClientWebSocket socket;
        private readonly string? bindAddress;

        protected virtual string Scheme => "ws";

        static DanmakuTransportWebSocket()
        {
            if (!RuntimeInformation.FrameworkDescription.StartsWith(".NET Framework", StringComparison.Ordinal))
                return;

            var headerInfoTable = typeof(WebHeaderCollection).Assembly.GetType("System.Net.HeaderInfoTable", false);
            if (headerInfoTable is null) return;

            var headerHashTable = headerInfoTable.GetField("HeaderHashTable", System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic);
            if (headerHashTable is null) return;

            if (headerHashTable.GetValue(null) is not Hashtable table) return;

            foreach (var key in new[] { "User-Agent", "Referer", "Accept" })
            {
                var info = table[key];
                if (info is null) continue;

                var isRequestRestrictedProperty = info.GetType().GetField("IsRequestRestricted", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
                if (isRequestRestrictedProperty is null) continue;

                isRequestRestrictedProperty.SetValue(info, false);
            }
        }

        public DanmakuTransportWebSocket(string? bindAddress = null)
        {
            this.bindAddress = bindAddress;
            this.socket = new ClientWebSocket();
            var options = this.socket.Options;
#if NET8_0_OR_GREATER
            // Inspect the status and Retry-After only; never log response headers.
            options.CollectHttpResponseDetails = true;
#endif
            options.UseDefaultCredentials = false;
            options.Credentials = null;
            options.Proxy = null;
            options.Cookies = null;
            options.SetRequestHeader("Origin", HttpApiClient.HttpHeaderOrigin);
            options.SetRequestHeader("Referer", HttpApiClient.HttpHeaderReferer);
            options.SetRequestHeader("User-Agent", HttpApiClient.HttpHeaderUserAgent);
            options.SetRequestHeader("Accept-Language", HttpApiClient.HttpHeaderAcceptLanguage);
            options.SetRequestHeader("Accept", "*/*");
            options.SetRequestHeader("Pragma", "no-cache");
            options.SetRequestHeader("Cache-Control", "no-cache");
        }

        public async Task<PipeReader> ConnectAsync(string host, int port, AllowedAddressFamily allowedAddressFamily, CancellationToken cancellationToken)
        {
            var b = new UriBuilder(this.Scheme, host, port, "/sub");

            // 连接超时 10 秒
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            cts.CancelAfter(TimeSpan.FromSeconds(10));

#if NET8_0_OR_GREATER
            try
            {
                if (!string.IsNullOrWhiteSpace(this.bindAddress))
                {
                    var handler = HttpClientWithBindAddress.CreateHandler(this.bindAddress, useProxy: false);
                    using var invoker = new HttpMessageInvoker(handler, disposeHandler: true);
                    await this.socket.ConnectAsync(b.Uri, invoker, cts.Token).ConfigureAwait(false);
                }
                else
                {
                    await this.socket.ConnectAsync(b.Uri, cts.Token).ConfigureAwait(false);
                }
            }
            catch (WebSocketException error) when (!cancellationToken.IsCancellationRequested &&
                IsTemporaryGatewayFailure(this.socket.HttpStatusCode, this.socket.HttpResponseHeaders?.ContainsKey("Retry-After") == true))
            {
                throw new DanmakuGatewayUnavailableException(this.socket.HttpStatusCode, error);
            }
            catch (OperationCanceledException error) when (!cancellationToken.IsCancellationRequested && cts.IsCancellationRequested)
            {
                throw new TimeoutException("弹幕服务器连接超时。", error);
            }
#else
            await this.socket.ConnectAsync(b.Uri, cts.Token).ConfigureAwait(false);
#endif
            return this.socket.UsePipeReader();
        }

        internal static bool IsTemporaryGatewayFailure(HttpStatusCode status, bool retryAfter) =>
            !retryAfter && status is HttpStatusCode.BadGateway or HttpStatusCode.ServiceUnavailable or HttpStatusCode.GatewayTimeout;

        public async Task SendAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken = default)
            => await this.socket.SendAsync(new ArraySegment<byte>(buffer, offset, count), WebSocketMessageType.Binary, true, cancellationToken).ConfigureAwait(false);

        public void Dispose() => this.socket.Dispose();
    }
}
