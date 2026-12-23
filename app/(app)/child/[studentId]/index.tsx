import { Ionicons } from "@expo/vector-icons";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View
} from "react-native";

import { AppHeader } from "../../../../components/ui/AppHeader";
import { Badge } from "../../../../components/ui/Badge";
import { Button } from "../../../../components/ui/Button";
import { Card } from "../../../../components/ui/Card";
import { PastelArt } from "../../../../components/ui/PastelArt";
import { Screen } from "../../../../components/ui/Screen";
import { useAuth } from "../../../../contexts/AuthContext";
import { useTheme } from "../../../../contexts/ThemeContext";
import { apiRequest, ApiError } from "../../../../lib/api";
import { formatDate, formatINR, statusLabel } from "../../../../lib/format";
import { tripLegs } from "../../../../lib/busTrip";
import {
  INK,
  INK_MUTED,
  pastelAt,
  SOFT_TEXT,
  SUCCESS_GREEN,
  TILE
} from "../../../../lib/pastel";
import {
  createPaymentOrder,
  createSchoolPaymentIntent,
  verifyPayment
} from "../../../../lib/payments";
import type {
  ChildMarksResponse,
  ChildTransport,
  DueItem,
  FeePaymentRow,
  ParentChild,
  PublishedExamResult,
  StudentFeeLedgerView
} from "../../../../lib/types";
import { showDialog } from "../../../../lib/dialog";
import { openRazorpayCheckout } from "../../../../lib/razorpay";
import { RazorpayCheckoutError, type RazorpaySuccess } from "../../../../lib/razorpayTypes";

type Tab = "dues" | "history" | "attendance" | "marks" | "transport";

type AttendanceStatus = "present" | "absent" | "late" | "leave";

interface AttendanceMonthData {
  month: string;
  today: string;
  weeklyOffDays: number[];
  summary: {
    percentage: number | null;
    present: number;
    absent: number;
    late: number;
    leave: number;
  };
  days: Array<{
    date: string;
    sessions: Partial<Record<"day" | "am" | "pm", AttendanceStatus>>;
  }>;
}

const ATTENDANCE_DOT: Record<AttendanceStatus, string> = {
  present: "#10B981",
  absent: "#F43F5E",
  late: "#F59E0B",
  leave: "#0EA5E9"
};

const addMonthStr = (ym: string, delta: number): string => {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

const formatMonthLabel = (ym: string): string => {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1, 1));
  return d.toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
};

const resolveParam = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? value[0] ?? "" : value ?? "";

export default function ChildDetailScreen() {
  const params = useLocalSearchParams<{ studentId: string | string[] }>();
  const studentId = resolveParam(params.studentId);
  const router = useRouter();
  const { user } = useAuth();
  const { theme } = useTheme();

  const [tab, setTab] = useState<Tab>("dues");
  const [ledger, setLedger] = useState<StudentFeeLedgerView | null>(null);
  const [transport, setTransport] = useState<ChildTransport | null>(null);
  const [payments, setPayments] = useState<FeePaymentRow[]>([]);
  const [exams, setExams] = useState<PublishedExamResult[]>([]);
  const [transportDues, setTransportDues] = useState<
    Array<{ _id: string; month: string; balance: number; status: string }>
  >([]);
  const [attendance, setAttendance] = useState<AttendanceMonthData | null>(null);
  const [attendanceMonth, setAttendanceMonth] = useState<string | null>(null);
  const [attendanceLoading, setAttendanceLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [payingKey, setPayingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successReceipt, setSuccessReceipt] = useState<string | null>(null);
  const [academicYear, setAcademicYear] = useState<string>("");
  const [childIndex, setChildIndex] = useState(0);
  /** Same pastel as this child's card on Home. */
  const summaryPastel = pastelAt(childIndex);

  const load = useCallback(async () => {
    if (!studentId) {
      return;
    }
    setError(null);

    const childrenRes = await apiRequest<{ data: ParentChild[] }>("/api/parent/children");
    const index = childrenRes.data.findIndex((c) => c._id === studentId);
    const child = childrenRes.data[index];
    if (!child) {
      throw new ApiError("Child not found for this parent account", 404);
    }
    setChildIndex(index);

    const year =
      child.academicYear ||
      `${new Date().getFullYear()}-${new Date().getFullYear() + 1}`;
    setAcademicYear(year);
    setTransport(child.transport ?? null);

    const fees = await apiRequest<{ data: StudentFeeLedgerView }>(
      `/api/parent/children/${studentId}/fees?academicYear=${encodeURIComponent(year)}`
    );
    setLedger(fees.data);

    // Prefer explicit children transport; fall back to normalized ledger bus.
    const ledgerBus = fees.data.student.bus;
    setTransport(child.transport ?? ledgerBus ?? null);

    const history = await apiRequest<{ data: FeePaymentRow[] }>(
      `/api/parent/children/${studentId}/payments?academicYear=${encodeURIComponent(year)}`
    );
    setPayments(history.data ?? []);

    try {
      const marksRes = await apiRequest<{ data: ChildMarksResponse }>(
        `/api/parent/children/${studentId}/marks?academicYear=${encodeURIComponent(year)}`
      );
      setExams(marksRes.data?.exams ?? []);
    } catch {
      setExams([]);
    }

    try {
      const tRes = await apiRequest<{
        data: { dues: Array<{ _id: string; month: string; balance: number; status: string }> };
      }>(`/api/parent/children/${studentId}/transport-fees?academicYear=${encodeURIComponent(year)}`);
      setTransportDues(tRes.data?.dues ?? []);
    } catch {
      setTransportDues([]);
    }

    try {
      const monthParam = attendanceMonth ? `?month=${encodeURIComponent(attendanceMonth)}` : "";
      const aRes = await apiRequest<{ data: AttendanceMonthData }>(
        `/api/parent/children/${studentId}/attendance${monthParam}`
      );
      setAttendance(aRes.data ?? null);
    } catch {
      setAttendance(null);
    }
  }, [studentId, attendanceMonth]);

  const changeAttendanceMonth = async (nextMonth: string) => {
    setAttendanceMonth(nextMonth);
    setAttendanceLoading(true);
    try {
      const aRes = await apiRequest<{ data: AttendanceMonthData }>(
        `/api/parent/children/${studentId}/attendance?month=${encodeURIComponent(nextMonth)}`
      );
      setAttendance(aRes.data ?? null);
    } catch {
      // keep previous month on transient error
    } finally {
      setAttendanceLoading(false);
    }
  };

  useEffect(() => {
    void (async () => {
      setLoading(true);
      try {
        await load();
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Unable to load child fees");
      } finally {
        setLoading(false);
      }
    })();
  }, [load]);

  const dues = useMemo(() => {
    const all: DueItem[] =
      ledger?.feeHeads.flatMap((h) =>
        h.periods.map((p) => ({
          feeHeadName: h.feeHeadName,
          periodLabel: p.periodLabel,
          displayLabel: p.displayLabel,
          amountDue: p.amountDue,
          balance: p.balance,
          dueDate: p.dueDate,
          status: p.status
        }))
      ) ?? [];
    return all.filter((d) => d.balance > 0);
  }, [ledger]);

  const combinedDue = useMemo(() => {
    if (dues.length === 0) return null;
    const totalBalance = dues.reduce((sum, d) => sum + d.balance, 0);
    const status = dues.some((d) => d.status === "overdue")
      ? "overdue"
      : dues.some((d) => d.status === "partial")
        ? "partial"
        : "pending";
    const earliestDueDate = dues
      .map((d) => d.dueDate)
      .filter((d): d is string => Boolean(d))
      .sort()[0];
    return { totalBalance, status, earliestDueDate, items: dues };
  }, [dues]);

  const onPay = async (items: DueItem[]) => {
    if (!studentId || !ledger || !academicYear || items.length === 0) {
      return;
    }

    const key = "combined-school-fee";
    setPayingKey(key);
    setSuccessReceipt(null);
    try {
      // Pay exact outstanding balance (late fee already included in ledger balance).
      const intent = await createSchoolPaymentIntent(
        studentId,
        academicYear,
        items.map((item) => ({
          feeHeadName: item.feeHeadName,
          periodLabel: item.periodLabel,
          amountPaid: item.balance
        }))
      );

      if (!intent?.feePaymentId || !intent.amount) {
        throw new Error("Payment intent was not created");
      }

      const order = await createPaymentOrder(intent.feePaymentId, intent.amount);
      if (!order?.orderId || !order.keyId) {
        throw new Error("Razorpay order was not created. Check Razorpay keys.");
      }

      let result: RazorpaySuccess;
      try {
        // Native Razorpay SDK on phones (UPI apps, netbanking, cards); checkout.js on web.
        result = await openRazorpayCheckout({
          keyId: order.keyId,
          orderId: order.orderId,
          amount: order.amount,
          currency: order.currency || "INR",
          name: theme.displayName,
          description: intent.description || `School Fee · ${academicYear}`,
          themeColor: theme.brand,
          prefillName: user?.name,
          prefillContact: ledger.student.parentPhone || user?.phone,
          prefillEmail: user?.email
        });
      } catch (err) {
        if (err instanceof RazorpayCheckoutError) {
          if (!err.cancelled) {
            showDialog({
              tone: "error",
              title: "Payment failed",
              message: [
                err.message,
                err.paymentId ? `Payment ID: ${err.paymentId}` : null,
                "No money was taken for this attempt. Try another method or try again."
              ]
                .filter(Boolean)
                .join("\n\n")
            });
          }
          return;
        }
        throw err;
      }

      await onCheckoutSuccess(intent.feePaymentId, result, "school");
    } catch (err) {
      showDialog({
        tone: "error",
        title: "Payment unavailable",
        message:
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Could not start payment. Try again."
      });
    } finally {
      setPayingKey(null);
    }
  };

  const onPayTransport = async (due: { _id: string; month: string; balance: number }) => {
    if (!studentId || !ledger || due.balance <= 0) {
      return;
    }

    const key = `transport-${due._id}`;
    setPayingKey(key);
    setSuccessReceipt(null);
    try {
      const order = await createPaymentOrder(due._id, due.balance, "transport");
      if (!order?.orderId || !order.keyId) {
        throw new Error("Razorpay order was not created. Check Razorpay keys.");
      }

      let result: RazorpaySuccess;
      try {
        result = await openRazorpayCheckout({
          keyId: order.keyId,
          orderId: order.orderId,
          amount: order.amount,
          currency: order.currency || "INR",
          name: theme.displayName,
          description: `Transport Fee · ${due.month}`,
          themeColor: theme.brand,
          prefillName: user?.name,
          prefillContact: ledger.student.parentPhone || user?.phone,
          prefillEmail: user?.email
        });
      } catch (err) {
        if (err instanceof RazorpayCheckoutError) {
          if (!err.cancelled) {
            showDialog({
              tone: "error",
              title: "Payment failed",
              message: [
                err.message,
                err.paymentId ? `Payment ID: ${err.paymentId}` : null,
                "No money was taken for this attempt. Try another method or try again."
              ]
                .filter(Boolean)
                .join("\n\n")
            });
          }
          return;
        }
        throw err;
      }

      await onCheckoutSuccess(due._id, result, "transport");
    } catch (err) {
      showDialog({
        tone: "error",
        title: "Payment unavailable",
        message:
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Could not start payment. Try again."
      });
    } finally {
      setPayingKey(null);
    }
  };

  const onCheckoutSuccess = async (
    feePaymentId: string,
    result: RazorpaySuccess,
    feeType: "school" | "transport" = "school"
  ) => {
    try {
      const verified = await verifyPayment({
        razorpayOrderId: result.razorpay_order_id,
        razorpayPaymentId: result.razorpay_payment_id,
        razorpaySignature: result.razorpay_signature,
        feePaymentId,
        feeType
      });
      setSuccessReceipt(verified.receiptNumber);
      await load();
      showDialog({
        tone: "success",
        title: "Payment successful",
        message: `Receipt ${verified.receiptNumber}`
      });
    } catch (err) {
      showDialog({
        tone: "error",
        title: "Verification failed",
        message: err instanceof ApiError ? err.message : "Contact school if amount was deducted"
      });
    }
  };

  return (
    <Screen
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            void load().finally(() => setRefreshing(false));
          }}
          tintColor={theme.brand}
        />
      }
    >
      <AppHeader
        showBack
        title={ledger?.student.name ?? "Child"}
        subtitle={ledger ? `Grade ${ledger.student.grade} · ${academicYear}` : "Loading…"}
      />

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={INK} />
        </View>
      ) : (
        <>
          <View style={[styles.summaryCard, { backgroundColor: summaryPastel.bg }]}>
            <PastelArt pastel={summaryPastel} icon="wallet-outline" />
            <Text style={styles.summaryLabel}>Outstanding balance</Text>
            {(() => {
              const transportBalance = transportDues.reduce((s, d) => s + d.balance, 0);
              const totalOutstanding = (ledger?.summary.outstandingBalance ?? 0) + transportBalance;
              return (
                <Text
                  style={[
                    styles.summaryValue,
                    {
                      color: totalOutstanding > 0 ? theme.danger : SUCCESS_GREEN
                    }
                  ]}
                >
                  {formatINR(totalOutstanding)}
                </Text>
              );
            })()}
            <View style={styles.summaryChips}>
              <View style={styles.summaryChip}>
                <Text style={styles.summaryChipText}>
                  Paid {formatINR(ledger?.summary.totalPaid ?? 0)}
                </Text>
              </View>
              <View style={styles.summaryChip}>
                <Text style={styles.summaryChipText}>
                  Overdue {formatINR(ledger?.summary.overdueAmount ?? 0)}
                </Text>
              </View>
            </View>
          </View>

          {successReceipt ? (
            <Card style={styles.successCard}>
              <View style={styles.successRow}>
                <Ionicons name="checkmark-circle" size={22} color={SUCCESS_GREEN} />
                <Text style={styles.successText}>Payment successful</Text>
              </View>
              <Button
                label={`View receipt ${successReceipt}`}
                variant="ghost"
                onPress={() => router.push(`/(app)/receipt/${successReceipt}`)}
              />
            </Card>
          ) : null}

          {error ? <Text style={{ color: theme.danger, marginBottom: 8 }}>{error}</Text> : null}

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.tabsScroll}
            contentContainerStyle={styles.tabs}
          >
            {(
              [
                ["dues", "Dues"],
                ["history", "History"],
                ["attendance", "Attendance"],
                ["marks", "Marks"],
                ["transport", "Bus"]
              ] as const
            ).map(([id, label]) => {
              const active = tab === id;
              return (
                <Pressable
                  key={id}
                  onPress={() => setTab(id)}
                  style={[styles.tab, active && styles.tabActive]}
                >
                  <Text style={[styles.tabText, active && styles.tabTextActive]}>{label}</Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {tab === "dues" ? (
            <View style={styles.list}>
              {!combinedDue && transportDues.length === 0 && !transport?.monthlyTransportFee ? (
                <Card>
                  <Text style={styles.muted}>No outstanding dues. You're all clear.</Text>
                </Card>
              ) : null}

              {combinedDue ? (
                <Card style={styles.dueCard}>
                  <View style={styles.dueTop}>
                    <View style={styles.rowIcon}>
                      <Ionicons name="document-text-outline" size={20} color={INK} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.dueTitle}>School Fee</Text>
                      <Text style={styles.dueSub}>
                        {academicYear}
                        {combinedDue.earliestDueDate
                          ? ` · Due ${formatDate(combinedDue.earliestDueDate)}`
                          : ""}
                      </Text>
                    </View>
                    <Badge
                      label={statusLabel(combinedDue.status)}
                      tone={
                        combinedDue.status === "overdue"
                          ? "danger"
                          : combinedDue.status === "partial"
                            ? "warning"
                            : "neutral"
                      }
                    />
                  </View>

                  <View style={styles.breakdown}>
                    {combinedDue.items.map((item) => (
                      <View
                        key={`${item.feeHeadName}-${item.periodLabel}`}
                        style={styles.breakdownRow}
                      >
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={styles.breakdownTitle} numberOfLines={1}>
                            {item.feeHeadName}
                          </Text>
                          <Text style={styles.breakdownSub} numberOfLines={1}>
                            {item.displayLabel}
                          </Text>
                        </View>
                        <Text style={styles.breakdownAmount}>{formatINR(item.balance)}</Text>
                      </View>
                    ))}
                  </View>

                  <View style={styles.dueBottom}>
                    <Text style={styles.dueAmount}>
                      {formatINR(combinedDue.totalBalance)}
                    </Text>
                    <Button
                      label="Pay now"
                      loading={payingKey === "combined-school-fee"}
                      onPress={() => void onPay(combinedDue.items)}
                    />
                  </View>
                </Card>
              ) : null}

              {transportDues.length > 0 || (transport?.monthlyTransportFee ?? 0) > 0 ? (
                <Card style={styles.dueCard}>
                  <View style={styles.dueTop}>
                    <View style={styles.rowIcon}>
                      <Ionicons name="bus-outline" size={20} color={INK} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.dueTitle}>Transport Fee</Text>
                      <Text style={styles.dueSub} numberOfLines={1}>
                        {transport?.busNumber ? `Bus ${transport.busNumber}` : "School Bus"}
                        {transport?.routeName ? ` · ${transport.routeName}` : ""}
                      </Text>
                    </View>
                    <Badge
                      label={
                        transportDues.length > 0
                          ? statusLabel(
                              transportDues.some((d) => d.status === "overdue")
                                ? "overdue"
                                : "pending"
                            )
                          : "Monthly"
                      }
                      tone={
                        transportDues.some((d) => d.status === "overdue")
                          ? "danger"
                          : transportDues.length > 0
                            ? "warning"
                            : "neutral"
                      }
                    />
                  </View>

                  {transportDues.length > 0 ? (
                    <View style={styles.breakdown}>
                      {transportDues.map((d) => (
                        <View key={d._id} style={styles.breakdownRow}>
                          <Text style={styles.breakdownTitle}>{d.month}</Text>
                          <Text style={styles.breakdownAmount}>{formatINR(d.balance)}</Text>
                        </View>
                      ))}
                    </View>
                  ) : null}

                  <View style={styles.dueBottom}>
                    <Text style={styles.dueAmount}>
                      {transportDues.length > 0
                        ? formatINR(transportDues.reduce((s, d) => s + d.balance, 0))
                        : `${formatINR(transport?.monthlyTransportFee ?? 0)} / mo`}
                    </Text>
                    {transportDues.length > 0 ? (
                      <Button
                        label={transportDues.length === 1 ? "Pay now" : `Pay ${transportDues[0].month}`}
                        loading={payingKey === `transport-${transportDues[0]._id}`}
                        onPress={() => void onPayTransport(transportDues[0])}
                      />
                    ) : null}
                  </View>
                </Card>
              ) : null}
            </View>
          ) : null}

          {tab === "history" ? (
            <View style={styles.list}>
              {payments.length === 0 ? (
                <Card>
                  <Text style={styles.muted}>No payments yet.</Text>
                </Card>
              ) : (
                payments.map((payment) => (
                  <Card
                    key={payment._id}
                    onPress={() => router.push(`/(app)/receipt/${payment.receiptNumber}`)}
                    style={styles.historyRow}
                  >
                    <View style={styles.rowIcon}>
                      <Ionicons name="receipt-outline" size={20} color={INK} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.dueTitle} numberOfLines={1}>
                        {payment.receiptNumber}
                      </Text>
                      <Text style={styles.dueSub}>
                        {formatDate(payment.paymentDate)} · {payment.paymentMode || "online"}
                      </Text>
                    </View>
                    <Text style={styles.paidAmount}>{formatINR(payment.totalAmountPaid)}</Text>
                  </Card>
                ))
              )}
            </View>
          ) : null}

          {tab === "attendance" ? (
            <View style={styles.list}>
              {!attendance ? (
                <Card>
                  <Text style={styles.muted}>Attendance not available yet.</Text>
                </Card>
              ) : (
                <>
                  <Card style={styles.dueCard}>
                    <View style={styles.monthHeader}>
                      <Pressable
                        onPress={() => void changeAttendanceMonth(addMonthStr(attendance.month, -1))}
                        style={styles.monthBtn}
                      >
                        <Ionicons name="chevron-back" size={18} color={INK} />
                      </Pressable>
                      <Text style={styles.monthTitle}>
                        {formatMonthLabel(attendance.month)}
                      </Text>
                      <Pressable
                        disabled={attendance.month >= attendance.today.slice(0, 7)}
                        onPress={() => void changeAttendanceMonth(addMonthStr(attendance.month, 1))}
                        style={[
                          styles.monthBtn,
                          attendance.month >= attendance.today.slice(0, 7) && { opacity: 0.3 }
                        ]}
                      >
                        <Ionicons name="chevron-forward" size={18} color={INK} />
                      </Pressable>
                    </View>

                    {attendanceLoading ? (
                      <ActivityIndicator size="small" color={INK} />
                    ) : (
                      <>
                        <View>
                          <Text style={styles.eyebrow}>Attendance this month</Text>
                          <Text
                            style={[
                              styles.attendancePct,
                              {
                                color:
                                  attendance.summary.percentage === null
                                    ? SOFT_TEXT
                                    : attendance.summary.percentage < 75
                                      ? theme.danger
                                      : SUCCESS_GREEN
                              }
                            ]}
                          >
                            {attendance.summary.percentage === null
                              ? "Not marked yet"
                              : `${attendance.summary.percentage}%`}
                          </Text>
                        </View>

                        <View style={styles.attPills}>
                          <View style={[styles.attPill, { backgroundColor: "#DCFCE7" }]}>
                            <Text style={[styles.attPillText, { color: "#166534" }]}>
                              Present {attendance.summary.present}
                            </Text>
                          </View>
                          <View style={[styles.attPill, { backgroundColor: "#FFE4E6" }]}>
                            <Text style={[styles.attPillText, { color: "#9F1239" }]}>
                              Absent {attendance.summary.absent}
                            </Text>
                          </View>
                          <View style={[styles.attPill, { backgroundColor: "#FEF3C7" }]}>
                            <Text style={[styles.attPillText, { color: "#92400E" }]}>
                              Late {attendance.summary.late}
                            </Text>
                          </View>
                          <View style={[styles.attPill, { backgroundColor: "#E0F2FE" }]}>
                            <Text style={[styles.attPillText, { color: "#075985" }]}>
                              Leave {attendance.summary.leave}
                            </Text>
                          </View>
                        </View>
                      </>
                    )}
                  </Card>

                  <Card style={styles.dueCard}>
                    <View style={styles.calRow}>
                      {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => (
                        <Text key={i} style={styles.calHeader}>
                          {d}
                        </Text>
                      ))}
                    </View>
                    {(() => {
                      const [y, m] = attendance.month.split("-").map(Number);
                      const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
                      const firstWeekday = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
                      const byDate = new Map(attendance.days.map((d) => [d.date, d.sessions]));
                      const cells: Array<{ key: string; day?: number; date?: string; off?: boolean }> = [];
                      for (let i = 0; i < firstWeekday; i++) {
                        cells.push({ key: `b-${i}` });
                      }
                      for (let day = 1; day <= daysInMonth; day++) {
                        const date = `${attendance.month}-${String(day).padStart(2, "0")}`;
                        const weekday = (firstWeekday + day - 1) % 7;
                        cells.push({
                          key: date,
                          day,
                          date,
                          off: attendance.weeklyOffDays.includes(weekday)
                        });
                      }
                      while (cells.length % 7 !== 0) {
                        cells.push({ key: `t-${cells.length}` });
                      }
                      const rows: typeof cells[] = [];
                      for (let i = 0; i < cells.length; i += 7) {
                        rows.push(cells.slice(i, i + 7));
                      }
                      return rows.map((row, rIdx) => (
                        <View key={rIdx} style={styles.calRow}>
                          {row.map((cell) => {
                            if (!cell.day || !cell.date) {
                              return <View key={cell.key} style={styles.calCell} />;
                            }
                            const sessions = byDate.get(cell.date);
                            const statuses = sessions
                              ? (["day", "am", "pm"] as const)
                                  .map((k) => sessions[k])
                                  .filter((s): s is AttendanceStatus => Boolean(s))
                              : [];
                            const isToday = cell.date === attendance.today;
                            return (
                              <View
                                key={cell.key}
                                style={[
                                  styles.calCell,
                                  isToday && styles.calCellToday
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.calDayText,
                                    cell.off && { color: SOFT_TEXT }
                                  ]}
                                >
                                  {cell.day}
                                </Text>
                                <View style={styles.calDots}>
                                  {statuses.map((st, idx) => (
                                    <View
                                      key={idx}
                                      style={[
                                        styles.calDot,
                                        { backgroundColor: ATTENDANCE_DOT[st] }
                                      ]}
                                    />
                                  ))}
                                </View>
                              </View>
                            );
                          })}
                        </View>
                      ));
                    })()}
                  </Card>
                </>
              )}
            </View>
          ) : null}

          {tab === "marks" ? (
            <View style={styles.list}>
              {exams.length === 0 ? (
                <Card>
                  <Text style={styles.muted}>No published exam results yet.</Text>
                </Card>
              ) : (
                exams.map((exam) => (
                  <Card key={exam.examId} style={styles.dueCard}>
                    <View style={styles.dueTop}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.dueTitle}>{exam.examName}</Text>
                        <Text style={styles.dueSub}>
                          {exam.examType}
                          {exam.term ? ` · ${exam.term}` : ""}
                        </Text>
                      </View>
                      <View style={styles.marksScoreBox}>
                        <Text style={styles.marksPct}>
                          {exam.percentage}% · {exam.overallGrade}
                        </Text>
                        <Text style={styles.breakdownSub}>
                          {exam.totalObtained}/{exam.totalMax}
                        </Text>
                      </View>
                    </View>

                    <View style={styles.breakdown}>
                      {exam.subjects.map((s) => (
                        <View key={s.subject} style={styles.breakdownRow}>
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <Text style={styles.breakdownTitle} numberOfLines={1}>
                              {s.subject}
                            </Text>
                            {s.remarks ? (
                              <Text style={styles.breakdownSub} numberOfLines={1}>
                                {s.remarks}
                              </Text>
                            ) : null}
                          </View>
                          <View style={styles.marksRowRight}>
                            <Text style={styles.breakdownAmount}>
                              {s.attendanceStatus === "absent"
                                ? "AB"
                                : s.attendanceStatus === "exempt"
                                  ? "EX"
                                  : `${s.marksObtained}/${s.maxMarks}`}
                            </Text>
                            {s.attendanceStatus === "present" ? (
                              <View style={styles.gradePill}>
                                <Text style={styles.gradePillText}>{s.gradeLetter}</Text>
                              </View>
                            ) : null}
                          </View>
                        </View>
                      ))}
                    </View>
                  </Card>
                ))
              )}
            </View>
          ) : null}

          {tab === "transport" ? (
            <Card>
              {transport?.busNumber ? (
                <View style={styles.busBlock}>
                  <Text style={styles.eyebrow}>Bus {transport.busNumber}</Text>
                  <Text style={styles.busTitle}>{transport.routeName || "School route"}</Text>
                  {(() => {
                    const legs = tripLegs(transport);
                    return (
                      <View style={styles.tripList}>
                        <View style={styles.tripRow}>
                          <View style={[styles.tripIcon, { backgroundColor: "#FDF1DC" }]}>
                            <Ionicons name="sunny" size={18} color="#B7791F" />
                          </View>
                          <View style={styles.tripText}>
                            <Text style={styles.eyebrow}>Morning pickup</Text>
                            <View style={styles.tripPath}>
                              <Text style={styles.busValue} numberOfLines={1}>
                                {legs.pickup}
                              </Text>
                              <Ionicons name="arrow-forward" size={14} color={SOFT_TEXT} />
                              <Text style={styles.busValue} numberOfLines={1}>
                                {legs.school}
                              </Text>
                            </View>
                          </View>
                        </View>
                        <View style={styles.tripRow}>
                          <View style={[styles.tripIcon, { backgroundColor: "#E6E4F7" }]}>
                            <Ionicons name="moon" size={18} color="#4E3F99" />
                          </View>
                          <View style={styles.tripText}>
                            <Text style={styles.eyebrow}>Evening drop</Text>
                            <View style={styles.tripPath}>
                              <Text style={styles.busValue} numberOfLines={1}>
                                {legs.school}
                              </Text>
                              <Ionicons name="arrow-forward" size={14} color={SOFT_TEXT} />
                              <Text style={styles.busValue} numberOfLines={1}>
                                {legs.eveningDrop}
                              </Text>
                            </View>
                          </View>
                        </View>
                      </View>
                    );
                  })()}
                  <View style={styles.feeCell}>
                    <Text style={styles.eyebrow}>Monthly bus fee</Text>
                    <Text style={styles.feeValue}>
                      {transport.monthlyTransportFee != null
                        ? formatINR(transport.monthlyTransportFee)
                        : "—"}
                    </Text>
                  </View>
                  <View style={{ marginTop: 6 }}>
                    {transport.trackingEnabled ? (
                      <Button
                        label="Track live"
                        icon={<Ionicons name="navigate" size={16} color="#FFFFFF" />}
                        onPress={() => router.push(`/(app)/child/${studentId}/bus`)}
                      />
                    ) : (
                      <Text style={styles.muted}>
                        Live tracking is not enabled for your school yet.
                      </Text>
                    )}
                  </View>
                </View>
              ) : (
                <Text style={styles.muted}>No active transport linked for this child.</Text>
              )}
            </Card>
          ) : null}
        </>
      )}

    </Screen>
  );
}

const styles = StyleSheet.create({
  center: { paddingVertical: 48, alignItems: "center" },
  muted: { color: SOFT_TEXT, fontSize: 14 },
  eyebrow: { fontSize: 13, color: SOFT_TEXT },
  summaryCard: {
    height: 180,
    borderRadius: 22,
    overflow: "hidden",
    padding: 20,
    justifyContent: "flex-end",
    marginBottom: 14
  },
  summaryLabel: { fontSize: 14, color: "#52525B" },
  summaryValue: { marginTop: 2, fontSize: 32, fontWeight: "800", letterSpacing: -0.8 },
  summaryChips: { flexDirection: "row", gap: 8, marginTop: 10, flexWrap: "wrap" },
  summaryChip: {
    backgroundColor: "rgba(255,255,255,0.7)",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999
  },
  summaryChipText: { fontSize: 12, fontWeight: "600", color: "#3F3F46" },
  successCard: { marginBottom: 14, gap: 12 },
  successRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  successText: { fontSize: 15, fontWeight: "700", color: INK },
  tabsScroll: { marginBottom: 14 },
  tabs: {
    flexDirection: "row",
    backgroundColor: TILE,
    borderRadius: 999,
    padding: 4,
    gap: 2
  },
  tab: { alignItems: "center", paddingVertical: 10, paddingHorizontal: 14, borderRadius: 999 },
  tabActive: { backgroundColor: INK },
  tabText: { fontSize: 13, fontWeight: "600", color: INK_MUTED },
  tabTextActive: { color: "#FFFFFF" },
  monthHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between"
  },
  monthBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: "#FFFFFF",
    alignItems: "center",
    justifyContent: "center"
  },
  monthTitle: { fontSize: 15, fontWeight: "700", color: INK },
  attendancePct: { marginTop: 2, fontSize: 28, fontWeight: "800", letterSpacing: -0.6 },
  attPills: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  attPill: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999 },
  attPillText: { fontSize: 12, fontWeight: "600" },
  calRow: { flexDirection: "row", justifyContent: "space-between", gap: 4 },
  calHeader: {
    flex: 1,
    textAlign: "center",
    fontSize: 11,
    fontWeight: "600",
    color: SOFT_TEXT,
    paddingBottom: 4
  },
  calCell: {
    flex: 1,
    height: 40,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    gap: 2
  },
  calCellToday: { backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: INK },
  calDayText: { fontSize: 12, fontWeight: "600", color: INK },
  calDots: { flexDirection: "row", gap: 3, height: 6 },
  calDot: { width: 5, height: 5, borderRadius: 3 },
  marksScoreBox: { alignItems: "flex-end" },
  marksPct: { fontSize: 16, fontWeight: "800", color: INK },
  marksRowRight: { flexDirection: "row", alignItems: "center", gap: 6 },
  gradePill: {
    backgroundColor: TILE,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6
  },
  gradePillText: { fontSize: 11, fontWeight: "700", color: INK },
  list: { gap: 10 },
  rowIcon: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: "#FFFFFF",
    alignItems: "center",
    justifyContent: "center"
  },
  dueCard: { gap: 14, padding: 16 },
  dueTop: { flexDirection: "row", gap: 12, alignItems: "center" },
  dueTitle: { fontSize: 15, fontWeight: "700", color: INK },
  dueSub: { marginTop: 3, fontSize: 13, color: SOFT_TEXT },
  breakdown: {
    backgroundColor: "#FFFFFF",
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 6
  },
  breakdownRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#E4E4E7"
  },
  breakdownTitle: { fontSize: 13, fontWeight: "600", color: INK },
  breakdownSub: { fontSize: 12, color: SOFT_TEXT, marginTop: 1 },
  breakdownAmount: { fontSize: 13, fontWeight: "700", color: INK },
  dueBottom: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12
  },
  dueAmount: { fontSize: 22, fontWeight: "800", color: INK, letterSpacing: -0.4 },
  historyRow: { flexDirection: "row", alignItems: "center", gap: 12, padding: 14 },
  paidAmount: { fontSize: 16, fontWeight: "800", color: SUCCESS_GREEN },
  busBlock: { gap: 10 },
  busTitle: { fontSize: 22, fontWeight: "800", color: INK, letterSpacing: -0.4 },
  tripList: { gap: 10 },
  tripRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: "#FFFFFF",
    borderRadius: 14,
    padding: 12
  },
  tripIcon: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center"
  },
  tripText: { flex: 1, minWidth: 0 },
  tripPath: { marginTop: 3, flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  feeCell: {
    backgroundColor: "#FFFFFF",
    borderRadius: 14,
    padding: 12
  },
  feeValue: { marginTop: 3, fontSize: 18, fontWeight: "800", color: INK, letterSpacing: -0.3 },
  busValue: { fontSize: 14, fontWeight: "600", color: INK, flexShrink: 1 }
});
